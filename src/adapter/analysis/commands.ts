import os from 'node:os'
import path from 'node:path'
import { resolveCmdText } from './cmd.js'
import { resolveRemoteCommand } from './commands-remote.js'
import { matchNativeCommand } from './native/dispatch.js'
import type { Argv, CommandContext, CommandEnv, CommandOptions, Operand, ResolveUnit } from './command-types.js'

const deleting = new Set(['rm', 'rmdir', 'unlink', 'mv'])
const deviceUtilities = new Set([
  'mkfs',
  'mkfs.ext2',
  'mkfs.ext3',
  'mkfs.ext4',
  'mkfs.xfs',
  'mkfs.btrfs',
  'mke2fs',
  'wipefs',
])
const contentReaders = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'rg'])
const windowsDeviceCommands = new Map([
  ['clear-disk', 'number'],
  ['initialize-disk', 'number'],
  ['format-volume', 'driveletter'],
  ['remove-partition', 'driveletter'],
])
const interpreters = new Map([
  ['bash', 'bash'],
  ['sh', 'posix'],
  ['dash', 'posix'],
  ['pwsh', 'powershell'],
  ['powershell', 'powershell'],
  ['python', 'python'],
  ['python3', 'python'],
  ['py', 'python'],
  ['node', 'javascript'],
  ['tsx', 'typescript'],
  ['ruby', 'unknown'],
  ['perl', 'unknown'],
  ['php', 'unknown'],
  ['zsh', 'unknown'],
  ['fish', 'unknown'],
])

/** 把开头未加引号的波浪号操作数规范化为主机家目录
 * （F-24）：与已验证的 `cd` 同属一个可信级别的 adapter 事实。`~user`
 * 形式与不可用的 homedir 保持不可解析（gap + null 操作数）。 */
function expandTildeOperand(value: string, index: number, options: CommandOptions, env: CommandEnv) {
  if (options.literalOperands?.[index] === true) return value // 带引号的 `~` 是字面量数据，不是展开
  const next = value.charAt(1)
  if (next !== '' && next !== '/' && next !== '\\') {
    env.gap('tilde-user', options.origin)
    return null
  }
  const home = os.homedir()
  if (typeof home !== 'string' || home === '') {
    env.gap('tilde-user', options.origin)
    return null
  }
  const rest = value.slice(2)
  if (rest === '') return home
  const api = options.context.platform === 'win32' ? path.win32 : path.posix
  return api.join(home, rest)
}

function emitTargets(action: string, operands: Operand[], options: CommandOptions, env: CommandEnv) {
  const { context, recursive = false, patterns = [] } = options
  const normalized = operands.map(({ value, index }) => ({
    value: typeof value === 'string' && value.startsWith('~') ? expandTildeOperand(value, index, options, env) : value,
    index,
  }))
  // D2（非宿主域）：执行域不是主机的删除绝不遍历主机路径。字面量操作数
  // 成为带域名标签的已知范围；证据层把域边界记为有意的 unknown。
  if (
    typeof context?.domain === 'string' &&
    context.domain !== 'host' &&
    (action === 'delete' || action === 'move-source')
  ) {
    const literals = normalized.filter(({ value }) => typeof value === 'string').map(({ value }) => value)
    if (literals.length > 0 || normalized.some(({ value }) => value == null)) {
      env.operation(
        action,
        {
          kind: 'unknown',
          reason: 'non-host-domain',
          ...(literals.length > 0 && {
            knownScope: literals.map(
              (value) => `${context.domain}: ${value}${recursive === true ? ' (recursive)' : ''}`,
            ),
          }),
        },
        options,
      )
      return
    }
    // 非宿主域中无操作数的破坏性调用没有可表达的内容。
    env.gap('command-options', options.origin)
    return
  }
  const api = context.platform === 'win32' ? path.win32 : path.posix
  const known = normalized.filter(({ value, index }) => typeof value === 'string' && !patterns[index])
  const usable = known.filter(
    ({ value }) => typeof value === 'string' && (api.isAbsolute(value) || api.isAbsolute(context.cwd ?? '')),
  )
  if (recursive === true && ['delete', 'move-source'].includes(action)) {
    if (options.exactRecursive === true) {
      // 归档工具精确移除它们归档的成员，并默认递归进入目录成员。把成员路径保留为
      // EXACT 目标，让证据层按真实条目类型拆分（文件计一个条目，
      // 目录因 recursive === true 而被遍历）。
      for (const { value } of usable) env.operation(action, { kind: 'exact', paths: [value] }, options)
    } else {
      for (const { value } of usable) env.operation(action, { kind: 'subtree', root: value }, options)
    }
  } else if (usable.length) {
    env.operation(action, { kind: 'exact', paths: usable.map(({ value }) => value) }, options)
  }
  for (const { value, index } of normalized) {
    if (typeof value !== 'string' || !patterns[index]) continue
    const root = api.parse(value).root
    const prefixEnd = value.search(/[*?[]/u)
    const prefix = prefixEnd < 0 ? '' : value.slice(0, prefixEnd)
    const split = Math.max(root.length, prefix.lastIndexOf('/') + 1, prefix.lastIndexOf(api.sep) + 1)
    const directory = value.slice(0, split)
    const base = api.isAbsolute(directory) ? directory : context.cwd && api.resolve(context.cwd, directory)
    if (base)
      env.operation(
        action,
        { kind: 'pattern', base, pattern: value.slice(split), dialect: options.powershell ? 'powershell' : 'posix' },
        options,
      )
    else env.operation(action, { kind: 'unknown', reason: 'relative-pattern' }, options)
  }
  if (normalized.some(({ value }) => value == null) || known.length > usable.length) {
    env.operation(action, { kind: 'unknown', reason: 'unresolved-target' }, { ...options, recursive })
  }
}

function posixFileCommand(name: string, args: Argv, options: CommandOptions, env: CommandEnv) {
  const operands = []
  let recursive = false
  let end = false
  let destination
  let unmodeled = false
  for (let i = 0; i < args.length; i++) {
    const value = args[i]
    if (!end && value === '--') {
      end = true
      continue
    }
    if (!end && value?.startsWith('-') && value !== '-') {
      if ((name === 'mv' || name === 'cp') && (value === '-t' || value === '--target-directory')) {
        destination = { value: args[++i] ?? null, index: i }
        continue
      }
      if ((name === 'mv' || name === 'cp') && value.startsWith('--target-directory=')) {
        destination = { value: value.slice(19), index: i }
        continue
      }
      if (name === 'rm' && (/^-[firdvIR]+$/u.test(value) || value === '--recursive')) recursive ||= /[rR]/u.test(value)
      else if (
        name === 'rm' &&
        /^(?:--force|--interactive(?:=(?:never|once|always))?|--one-file-system|--no-preserve-root|--preserve-root(?:=all)?|--dir|--verbose)$/u.test(
          value,
        )
      )
        continue
      else if (name === 'rmdir' && (value === '-p' || value === '--parents')) unmodeled = true
      else if (
        ![
          '-v',
          '-f',
          '-i',
          '-n',
          '-T',
          '-r',
          '-R',
          '-a',
          '-p',
          '-d',
          '--verbose',
          '--force',
          '--no-clobber',
          '--no-target-directory',
        ].includes(value)
      )
        unmodeled = true
      continue
    }
    operands.push({ value, index: i })
  }
  if (unmodeled) {
    env.gap('command-options', options.origin)
    if (deleting.has(name) && operands.length)
      env.candidate('unverified-effect', 'Deletion options could not be interpreted', undefined, options.origin)
    return
  }
  if (name === 'mv' || name === 'cp') {
    destination ??= operands.pop()
    if (!destination || !operands.length) return
    emitTargets(
      name === 'mv' ? 'move-source' : 'copy-content',
      operands,
      { ...options, recursive: name === 'mv' || recursive },
      env,
    )
    emitTargets('write-content', [destination], options, env)
  } else {
    emitTargets('delete', operands, { ...options, recursive }, env)
  }
}

function contentCommand(name: string, args: Argv, options: CommandOptions, env: CommandEnv) {
  const searching = name === 'grep' || name === 'rg'
  const targets = []
  let needPattern = searching
  let end = false
  let expects
  for (const [index, value] of args.entries()) {
    if (expects) {
      if (expects === 'file') targets.push({ value, index })
      expects = undefined
      continue
    }
    if (!end && value === '--') {
      end = true
      continue
    }
    if (!end && typeof value === 'string' && value.startsWith('-') && value !== '-') {
      if (searching && /^(?:-e|--regexp)(?:=.*)?$/u.test(value)) {
        needPattern = false
        if (!value.includes('=')) expects = 'value'
      } else if (searching && ['-f', '--file'].includes(value)) {
        needPattern = false
        expects = 'file'
      } else if (['head', 'tail'].includes(name) && ['-n', '-c', '--lines', '--bytes'].includes(value))
        expects = 'value'
      else if (
        searching &&
        ['-g', '--glob', '--include', '--exclude', '-A', '-B', '-C', '-m', '--max-count'].includes(value)
      )
        expects = 'value'
      continue
    }
    if (needPattern) {
      needPattern = false
      continue
    }
    if (value !== '-') targets.push({ value, index })
  }
  emitTargets('read-content', targets, options, env)
}

const psActions = new Map([
  ['remove-item', 'delete'],
  ['move-item', 'move-source'],
  ['rename-item', 'move-source'],
  ['copy-item', 'copy-content'],
  ['get-content', 'read-content'],
  ['select-string', 'read-content'],
  ['set-content', 'write-content'],
  ['add-content', 'write-content'],
  ['clear-content', 'truncate-content'],
  ['out-file', 'write-content'],
  ['get-item', 'metadata'],
  ['get-childitem', 'metadata'],
  ['test-path', 'metadata'],
])
const psAliases = new Map([
  ['ri', 'remove-item'],
  ['mi', 'move-item'],
  ['ren', 'rename-item'],
  ['cpi', 'copy-item'],
  ['gc', 'get-content'],
  ['sls', 'select-string'],
  ['sc', 'set-content'],
  ['ac', 'add-content'],
  ['clc', 'clear-content'],
  ['gi', 'get-item'],
  ['gci', 'get-childitem'],
  ['ls', 'get-childitem'],
])

function psFileCommand(name: string, args: Argv, options: CommandOptions, env: CommandEnv) {
  const action = psActions.get(name) as string
  let destination
  let preview = false
  let recursive: boolean | 'unknown' = action === 'move-source'
  let unmodeled = false
  let paths = []
  const positionals = []
  const patterns = []
  const namedValues = new Set([
    'filter',
    'include',
    'exclude',
    'credential',
    'erroraction',
    'errorvariable',
    'warningaction',
    'warningvariable',
    'informationaction',
    'informationvariable',
    'outvariable',
    'outbuffer',
    'pipelinevariable',
    'progressaction',
    'value',
    'encoding',
    'stream',
    'totalcount',
    'readcount',
    'tail',
    'delimiter',
    'depth',
    'width',
    'inputobject',
    'context',
    'pattern',
  ])
  for (let i = 0; i < args.length; i++) {
    const value = args[i]
    if (options.literalOperands?.[i]) {
      positionals.push({ value, index: i })
      continue
    }
    if (typeof value !== 'string' || !value.startsWith('-')) {
      positionals.push({ value, index: i })
      continue
    }
    const arg = /^-([^:]+)(?::(.*))?$/u.exec(value)
    const option = arg?.[1]?.toLowerCase() ?? ''
    const attached = arg?.[2]
    const operand = () =>
      attached === undefined ? { value: args[++i] ?? null, index: i } : { value: attached, index: i }
    if (['path', 'literalpath', 'pspath', 'lp', 'filepath'].includes(option)) {
      const target = operand()
      paths.push(target)
      patterns[target.index] = option === 'path' && typeof target.value === 'string' && /[*?[]/u.test(target.value)
      // PowerShell 允许一个路径参数接收逗号分隔的数组；解析器会把数组元素展开成
      // 连续的非选项 token。删除、读取等以路径为主体的参数必须把这些元素全部计入，
      // 否则多文件删除会被当成单文件而绕过阈值。写内容类命令的后续位置参数可能是
      // 内容值，因此只对路径即操作数的动作展开。
      if (['delete', 'read-content', 'metadata', 'move-source', 'copy-content'].includes(action)) {
        while (i + 1 < args.length) {
          const next = args[i + 1]
          if (typeof next !== 'string' || next.startsWith('-')) break
          const extra = { value: next, index: ++i }
          paths.push(extra)
          patterns[extra.index] = option === 'path' && /[*?[]/u.test(next)
        }
      }
    } else if (['destination', 'newname'].includes(option)) destination = operand()
    else if (option === 'recurse')
      recursive =
        attached === undefined || /^\$?true$/iu.test(attached)
          ? true
          : /^\$?false$/iu.test(attached)
            ? false
            : 'unknown'
    else if (option === 'whatif' || option === 'wi')
      preview =
        !['read-content', 'metadata'].includes(action) && (attached === undefined || /^\$?true$/iu.test(attached))
    else if (namedValues.has(option)) operand()
    else if (
      ![
        'force',
        'confirm',
        'cf',
        'verbose',
        'debug',
        'raw',
        'passthru',
        'name',
        'file',
        'directory',
        'append',
        'nonewline',
      ].includes(option)
    )
      unmodeled = true
  }
  if (!paths.length) {
    paths = positionals.slice(name === 'select-string' ? 1 : 0, name === 'select-string' ? 2 : 1)
    for (const item of paths) patterns[item.index] = typeof item.value === 'string' && /[*?[]/u.test(item.value)
    // 路径即操作数的动作允许位置参数本身就是逗号路径数组；删除尤其不能只取首项。
    if (['delete', 'read-content', 'metadata'].includes(action) && name !== 'select-string' && positionals.length > 1) {
      paths = positionals
      for (const item of paths) patterns[item.index] = typeof item.value === 'string' && /[*?[]/u.test(item.value)
    }
  }
  if ((action === 'move-source' || action === 'copy-content') && !destination)
    destination = positionals.find((item) => !paths.includes(item))
  if (unmodeled) {
    env.gap('command-options', options.origin)
    if (['delete', 'move-source'].includes(action))
      env.candidate('unverified-effect', 'File operation options could not be interpreted', undefined, options.origin)
  }
  // DSR-031 决定 9：没有显式路径的 PowerShell 删除会消费流水线输入
  // （`Get-ChildItem … | Remove-Item`）。只证明删除意图与紧邻的上游元素，
  // 因此目标保持 unknown 并带非空已知范围——绝不臆造路径。空 knownScope 会
  // 拒绝一个无范围的 unknown 目标；预览（`-WhatIf`）不删除任何内容（D3）。
  if (action === 'delete' && paths.length === 0 && (options.pipeline?.index ?? 0) > 0) {
    if (!preview) {
      const pipelineSource = options.pipeline?.source
      const source = typeof pipelineSource === 'string' && pipelineSource.length > 0 ? pipelineSource : null
      env.operation(
        'delete',
        {
          kind: 'unknown',
          reason: 'pipeline-input',
          knownScope: [
            source ? `pipeline input of \`${source}\`` : 'pipeline input (adjacent upstream element is not provable)',
          ],
        },
        { ...options, recursive },
      )
    }
    return
  }
  emitTargets(action, paths, { ...options, patterns, recursive, preview }, env)
  if (destination) {
    // Rename-Item 以源文件的父目录为基准解释 NewName。
    if (name === 'rename-item' && typeof paths[0]?.value === 'string' && typeof destination.value === 'string') {
      const api = options.context.platform === 'win32' ? path.win32 : path.posix
      destination = { ...destination, value: api.join(api.dirname(paths[0].value), destination.value) }
    }
    emitTargets('write-content', [destination], { ...options, preview }, env)
  }
}

function windowsDeviceCommand(name: string, args: Argv, options: CommandOptions, env: CommandEnv) {
  const parameter = windowsDeviceCommands.get(name)
  const matches = []
  let preview = false
  for (const [index, argument] of args.entries()) {
    if (typeof argument !== 'string' || options.literalOperands?.[index]) continue
    const match = /^-([^:]+)(?::(.*))?$/u.exec(argument)
    if (!match) continue
    const flag = match[1].toLowerCase()
    if (flag === parameter) matches.push(match[2] ?? args[index + 1])
    if (flag === 'whatif' || flag === 'wi') preview = match[2] === undefined || /^\$?true$/iu.test(match[2])
  }
  if (preview) return
  const [value] = matches
  const diskNumber =
    parameter === 'number' && typeof value === 'string' && /^\d{1,8}$/u.test(value) ? Number(value) : undefined
  const driveLetter =
    parameter === 'driveletter' && typeof value === 'string' && /^[a-z]$/iu.test(value)
      ? value.toUpperCase()
      : undefined
  if (matches.length !== 1 || (diskNumber === undefined && driveLetter === undefined)) {
    env.candidate('unverified-effect', 'Storage mutation selector could not be determined', undefined, options.origin)
    return
  }
  const deviceMutation = diskNumber === undefined ? { driveLetter } : { diskNumber }
  env.operation(
    'write-content',
    { kind: 'unknown', reason: 'storage-selector' },
    { ...options, details: { deviceMutation } },
  )
}

// --- 覆盖补充：find、流式删除、shred、rsync、包装器、cmd ---

const FIND_VALUE_PREDICATES = new Set([
  '-maxdepth',
  '-mindepth',
  '-type',
  '-size',
  '-mtime',
  '-mmin',
  '-atime',
  '-amin',
  '-ctime',
  '-cmin',
  '-perm',
  '-user',
  '-group',
  '-uid',
  '-gid',
  '-links',
  '-newer',
  '-lname',
  '-printf',
  '-fprintf',
  '-fstype',
  '-context',
  '-samefile',
])
const FIND_FLAG_PREDICATES = new Set([
  '-print',
  '-print0',
  '-ls',
  '-quit',
  '-prune',
  '-depth',
  '-xdev',
  '-mount',
  '-noleaf',
  '-daystart',
  '-follow',
  '-not',
  '-a',
  '-o',
  '-and',
  '-or',
  '-L',
  '-P',
  '-H',
  '-true',
  '-false',
  '-empty',
  '-d',
])
const FIND_EXEC_FAMILY = new Set(['rm', 'rmdir', 'unlink'])

/** `find` 删除形式（F-01/F-02）：`-delete` 与 `-exec <rm family>`。所有只读
 * 的 find 用法保持不变（D3/D4）。已确认的删除绝不作为裸 gap 丢弃（D1）：
 * 无法证明的谓词保留起始点作为决策范围（动态确认），无法解析的起始点升级为
 * unverified-effect 风险候选（沿用既有拒绝语义），只有提示式 exec 与缺失起始点
 * 的形式保留为普通 gap。 */
function findCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  const bases = []
  let index = 0
  let dynamicBase = false
  while (index < args.length) {
    const cur = args[index]
    if (typeof cur !== 'string') {
      dynamicBase = true
      index += 1
      continue
    } // 一个动态起始点
    if (cur.startsWith('-') || cur === '!') break
    bases.push(cur)
    index += 1
  }
  const rest = args.slice(index)
  const strayBases = []
  let deleteMode = false
  let matchPattern
  let unmodeled = false
  let execRm = false
  let execPrompted = false
  let execOther = false
  for (let i = 0; i < rest.length; i++) {
    const value = rest[i]
    if (typeof value !== 'string') {
      unmodeled = true
      dynamicBase = true // 动态裸词可能是另一个起始点
      continue
    }
    if (value === '!' || value === '(' || value === ')') {
      unmodeled = true // 操作符分组无法界定范围
      continue
    }
    if (!value.startsWith('-')) {
      strayBases.push(value) // 额外的起始点：并入范围，绝不丢弃
      continue
    }
    if (value === '-delete') {
      deleteMode = true
      continue
    }
    if (value === '-name' || value === '-iname') {
      matchPattern ??= { kind: 'name', value: rest[++i] }
      continue
    }
    if (value === '-path' || value === '-ipath' || value === '-wholename') {
      matchPattern ??= { kind: 'path', value: rest[++i] }
      continue
    }
    if (value === '-regex' || value === '-iregex') {
      matchPattern ??= { kind: 'regex', value: rest[++i] }
      continue
    }
    if (FIND_VALUE_PREDICATES.has(value)) {
      i += 1
      continue
    }
    if (FIND_FLAG_PREDICATES.has(value)) continue
    if (value === '-exec' || value === '-execdir' || value === '-ok' || value === '-okdir') {
      const tokens = []
      let end = i
      for (let j = i + 1; j < rest.length; j++) {
        end = j
        const token = rest[j]
        if (token === ';' || token === '+') break
        // 转义的 `\;` 以动态词到达分析器；语法所要求的 `{}` 证明了终止符的读法。
        if (token === null) {
          if (tokens.includes('{}')) break
          unmodeled = true
          break
        }
        tokens.push(token)
      }
      i = end
      if (value === '-ok' || value === '-okdir') {
        execPrompted = true
        continue
      }
      const program = tokens[0]
      if (typeof program !== 'string' || !FIND_EXEC_FAMILY.has(program)) {
        execOther = true
        continue
      }
      if (tokens.slice(1).some((token) => token === '-i' || token === '--interactive')) {
        execPrompted = true
        continue
      }
      execRm = true
      continue
    }
    unmodeled = true
  }
  if (!deleteMode && !execRm) {
    // 无已确认删除：仅覆盖缺口（D3），绝不产生操作或风险候选。
    if (unmodeled || execPrompted) {
      env.gap('command-options', options.origin)
      return
    }
    if (execOther) env.gap('unmodeled-command', options.origin)
    return
  }
  // 已确认的删除必须产出可用于决策的事实（D1），绝不只是一个裸 gap。
  if (execPrompted) {
    env.gap('command-options', options.origin)
    return
  } // 提示会门控该删除（F-02）
  if (execOther) env.gap('unmodeled-command', options.origin) // 非 rm 的 exec 保持放行；-delete 仍生效
  if (dynamicBase) {
    env.candidate(
      'unverified-effect',
      'Find deletion scope could not be resolved: the start point is not statically known',
      undefined,
      options.origin,
    )
    return
  }
  if (bases.length + strayBases.length === 0) {
    env.gap('command-options', options.origin) // 用法错误：find 需要起始路径
    return
  }
  const api = options.context.platform === 'win32' ? path.win32 : path.posix
  const cwd = options.context.cwd
  const starts = [...bases, ...strayBases].map((base) =>
    api.isAbsolute(base) ? base : typeof cwd === 'string' && api.isAbsolute(cwd) ? api.resolve(cwd, base) : null,
  )
  if (starts.some((start) => start === null)) {
    // 起始点无法锚定；字面量文本保留为范围（F-01b）。
    env.operation(
      'delete',
      { kind: 'unknown', reason: 'find-base-unresolved', knownScope: [...bases, ...strayBases] },
      options,
    )
    return
  }
  if (unmodeled || (matchPattern !== undefined && typeof matchPattern.value !== 'string')) {
    // 谓词集合不能完全证明，但每个匹配都落在起始点内：字面量起始点保留为
    // 决策范围（动态确认）。
    env.operation(
      'delete',
      { kind: 'unknown', reason: 'find-predicate-unresolved', knownScope: starts },
      { ...options, recursive: true },
    )
    return
  }
  if (execRm) {
    for (const start of starts) {
      env.operation('delete', { kind: 'unknown', reason: 'find-exec-targets', knownScope: [start] }, options)
    }
  }
  if (deleteMode) {
    for (const start of starts) {
      if (matchPattern?.kind === 'name') {
        env.operation(
          'delete',
          { kind: 'pattern', base: start, pattern: matchPattern.value, dialect: 'posix' },
          { ...options, recursive: true },
        )
      } else if (matchPattern !== undefined) {
        env.operation(
          'delete',
          { kind: 'unknown', reason: 'find-path-match', knownScope: [`${start} matching ${matchPattern.value}`] },
          options,
        )
      } else {
        env.operation('delete', { kind: 'subtree', root: start }, { ...options, recursive: true })
      }
    }
  }
}

const XARGS_VALUE_FLAGS = new Set(['-n', '-P', '-s', '-d', '-I', '-E', '-e', '-L', '-a'])
const XARGS_FLAGS = new Set([
  '-0',
  '-r',
  '-t',
  '-p',
  '-x',
  '-q',
  '-o',
  '--null',
  '--no-run-if-empty',
  '--exit',
  '--verbose',
  '--interactive',
])
const PARALLEL_VALUE_FLAGS = new Set([
  '-j',
  '-a',
  '-S',
  '-d',
  '-I',
  '-N',
  '-L',
  '-t',
  '--jobs',
  '--arg-file',
  '--sshlogin',
  '--workdir',
  '--delimiter',
  '--replace-str',
  '--timeout',
  '--tagstring',
  '--retries',
  '--block',
  '--results',
  '--joblog',
  '--env',
  '--files',
])
const STREAM_FED_FAMILY = new Set(['rm', 'rmdir', 'shred', 'unlink', 'mv'])

/** `xargs`/`parallel` 携带字面量破坏性内层 argv（F-03, D5）：喂入的目标是一条流，
 * 因此范围为流加内层 argv。动态的内层程序或非破坏性的内层命令保留为 gap——
 * 绝不成为风险候选。 */
function streamFedCommand(name: string, args: Argv, options: CommandOptions, env: CommandEnv) {
  const valueFlags = name === 'parallel' ? PARALLEL_VALUE_FLAGS : XARGS_VALUE_FLAGS
  const flags = name === 'parallel' ? null : XARGS_FLAGS
  const separator = name === 'parallel' ? ':::' : undefined
  let unmodeled = false
  let i = 0
  while (i < args.length) {
    const value = args[i]
    if (typeof value !== 'string') {
      unmodeled = true
      break
    }
    if (value === separator) break
    if (!value.startsWith('-') || value === '-' || value === '--') break
    if (valueFlags.has(value)) {
      i += 2
      continue
    }
    if (/^--[^=\s]+=/u.test(value) || /^-[a-z]\d/iu.test(value)) {
      i += 1
      continue
    }
    if (flags === null || flags.has(value)) {
      i += 1
      continue
    }
    i += 1 // 未知标志会在运行时被拒绝；它无法隐藏内层命令
  }
  const program = args[i]
  const innerFlags = []
  for (let j = i + 1; j < args.length; j++) {
    const value = args[j]
    if (value === separator) break
    if (typeof value !== 'string') {
      unmodeled = true
      break
    }
    innerFlags.push(value)
  }
  if (unmodeled || program === null) {
    env.gap('unmodeled-command', options.origin) // 动态内层 argv（D5）：gap，绝不是风险候选
    return
  }
  if (typeof program !== 'string' || program.startsWith('-')) return // 裸 `xargs` 执行 echo
  const destructive = STREAM_FED_FAMILY.has(program) || (program === 'git' && innerFlags[0] === 'rm')
  if (!destructive) {
    env.gap('unmodeled-command', options.origin)
    return
  }
  env.operation(
    'delete',
    { kind: 'unknown', reason: 'stream-fed-targets', knownScope: ['stdin stream', [program, ...innerFlags].join(' ')] },
    options,
  )
}

/** `shred`（F-04，lead 裁决 2026-11-18）：粉碎总是按删除定级，
 * 无论是否带 `-u`；`--help`/`--version` 是无副作用的查询。 */
function shredCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  const operands = []
  let unmodeled = false
  for (let i = 0; i < args.length; i++) {
    const value = args[i]
    if (typeof value !== 'string') {
      operands.push({ value, index: i })
      continue
    }
    if (value === '--') {
      for (let j = i + 1; j < args.length; j++) operands.push({ value: args[j], index: j })
      break
    }
    if (value === '--help' || value === '--version') return
    if (value.startsWith('-') && value !== '-') {
      if (['-n', '--iterations', '-s', '--size', '--random-source'].includes(value)) {
        i += 1
        continue
      }
      if (
        /^-[fuzwxv]+$/u.test(value) ||
        value === '--remove' ||
        /^--(?:remove|iterations|size|random-source)=/u.test(value) ||
        value === '--zero' ||
        value === '--force'
      )
        continue
      unmodeled = true
      continue
    }
    operands.push({ value, index: i })
  }
  if (unmodeled) {
    env.gap('command-options', options.origin)
    return
  }
  if (operands.length === 0) {
    env.gap('command-options', options.origin)
    return
  }
  emitTargets('delete', operands, options, env)
}

const RSYNC_FLAG_LETTERS = new Set([...'arRvzqnclptgodDHXASKuibWLPCE0kfh8Ixm'])
const RSYNC_VALUE_FLAGS = new Set([
  '--exclude',
  '--exclude-from',
  '--include',
  '--include-from',
  '--filter',
  '--rsh',
  '--block-size',
  '--max-size',
  '--min-size',
  '--max-delete',
  '--timeout',
  '--contimeout',
  '--bwlimit',
  '--temp-dir',
  '--compare-dest',
  '--copy-dest',
  '--link-dest',
  '--backup-dir',
  '--files-from',
  '--rsync-path',
  '--port',
  '--password-file',
  '--out-format',
  '--log-file',
  '--log-file-format',
  '--modify-window',
  '--usermap',
  '--groupmap',
  '--chown',
  '--iconv',
  '--protocol',
  '--sockopts',
])
const RSYNC_BOOL_FLAGS = new Set([
  '--archive',
  '--recursive',
  '--relative',
  '--verbose',
  '--quiet',
  '--checksum',
  '--links',
  '--copy-links',
  '--copy-dirlinks',
  '--copy-unsafe-links',
  '--safe-links',
  '--perms',
  '--executability',
  '--times',
  '--group',
  '--owner',
  '--devices',
  '--specials',
  '--dry-run',
  '--whole-file',
  '--one-file-system',
  '--ignore-times',
  '--size-only',
  '--stats',
  '--progress',
  '--partial',
  '--prune-empty-dirs',
  '--numeric-ids',
  '--super',
  '--8-bit-output',
  '--human-readable',
  '--itemize-changes',
  '--ignore-existing',
  '--ignore-errors',
  '--keep-dirlinks',
  '--hard-links',
  '--sparse',
  '--append',
  '--append-verify',
  '--list-only',
  '--no-implied-dirs',
])
const RSYNC_DELETE_FLAGS = new Set([
  '--delete',
  '--delete-before',
  '--delete-during',
  '--delete-delay',
  '--delete-after',
  '--delete-excluded',
  '--delete-missing-args',
])

// `host:path` / `user@host:path` / `[ipv6]:path` 是远程
// 目标；Windows 盘符路径（`C:\...`、`C:/...`）保持为本地。
function rsyncRemoteTarget(value: unknown) {
  if (typeof value !== 'string') return false
  if (/^[A-Za-z]:[\\/]/u.test(value)) return false
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    return close > 1 && value[close + 1] === ':'
  }
  const colon = value.indexOf(':')
  if (colon <= 0) return false
  const host = value.slice(0, colon)
  return !host.includes('/') && !host.includes('\\')
}

/** `rsync --delete*` 对目标树建模（F-05）；不带删除标志的形式保留既有的
 * 覆盖缺口放行，`-n`/`--dry-run` 是已证明的预览。无法解析的目标（变量、展开、
 * 替换）是事故发生形态（2026-11-14）：删除按命令形状确认，而不是被丢弃——
 * 绝不解析为源文本并不认同的字面量路径。 */
function rsyncCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  let deleteMode = false
  let preview = false
  let unmodeled = false
  const positionals = []
  for (let i = 0; i < args.length; i++) {
    const value = args[i]
    if (typeof value !== 'string') {
      positionals.push({ value: null, index: i })
      continue
    }
    if (value === '--') {
      for (let j = i + 1; j < args.length; j++) positionals.push({ value: args[j], index: j })
      break
    }
    if (value === '--help' || value === '--version') return
    if (value.startsWith('-') && value !== '-') {
      if (value.startsWith('--')) {
        if (RSYNC_DELETE_FLAGS.has(value)) {
          deleteMode = true
          continue
        }
        if (value === '--dry-run') {
          preview = true
          continue
        }
        if (RSYNC_VALUE_FLAGS.has(value)) {
          i += 1
          continue
        }
        if (/^--[^=\s]+=/u.test(value)) {
          if (
            RSYNC_VALUE_FLAGS.has(value.slice(0, value.indexOf('='))) ||
            RSYNC_BOOL_FLAGS.has(value.slice(0, value.indexOf('=')))
          )
            continue
          unmodeled = true
          continue
        }
        if (RSYNC_BOOL_FLAGS.has(value)) continue
        unmodeled = true
        continue
      }
      if (value === '-e') {
        i += 1
        continue
      }
      if (/^-[a-z]+$/iu.test(value)) {
        for (const letter of value.slice(1)) {
          if (letter === 'n') preview = true
          else if (!RSYNC_FLAG_LETTERS.has(letter)) {
            unmodeled = true
            break
          }
        }
        continue
      }
      unmodeled = true
      continue
    }
    positionals.push({ value, index: i })
  }
  if (unmodeled) {
    env.gap('command-options', options.origin)
    return
  }
  // 上传到远程时，提取能从字面量确定的本地源文件。
  // 与 --delete 相互独立，因此该读取事实可与下方的删除分支共存；该分支不变。
  if (positionals.length >= 2) {
    const target = positionals[positionals.length - 1]
    if (typeof target.value === 'string' && rsyncRemoteTarget(target.value)) {
      for (const source of positionals.slice(0, -1)) {
        if (typeof source.value !== 'string' || source.value === '-') continue
        if (rsyncRemoteTarget(source.value)) continue
        env.operation('read-content', { kind: 'exact', paths: [source.value] }, options)
      }
    }
  }
  if (!deleteMode) {
    env.gap('unmodeled-command', options.origin)
    return
  }
  if (positionals.length < 2) {
    env.gap('command-options', options.origin)
    return
  }
  // 删除范围是最后一个位置参数（目标副本）；动态源不影响它。
  const destination = positionals[positionals.length - 1]
  const sources = positionals.slice(0, -1)
  // 远程目标（`host:path`）不能按本机路径解析。保留已证实的删除操作和已知范围，目标记为 unknown。
  if (typeof destination.value === 'string' && rsyncRemoteTarget(destination.value)) {
    const sourceText = sources.some((source) => source.value === null)
      ? '(unresolved source)'
      : sources.map((source) => source.value).join(' ')
    env.operation(
      'delete',
      {
        kind: 'unknown',
        reason: 'rsync-remote-delete-target',
        knownScope: [`rsync --delete ${sourceText} -> ${destination.value}`],
      },
      { ...options, recursive: true, preview, details: { rsyncDelete: true } },
    )
    return
  }
  if (destination.value === null) {
    const sourceText = sources.some((source) => source.value === null)
      ? '(unresolved source)'
      : sources.map((source) => source.value).join(' ')
    env.operation(
      'delete',
      {
        kind: 'unknown',
        reason: 'rsync-delete-target',
        knownScope: [`rsync --delete ${sourceText} -> (unresolved destination expression)`],
      },
      { ...options, recursive: true, preview, details: { rsyncDelete: true } },
    )
    return
  }
  emitTargets('delete', [destination], { ...options, recursive: true, preview, details: { rsyncDelete: true } }, env)
}

interface WrapperSpec {
  valueFlags?: Set<string>
  boolFlags?: Set<string>
  interactive?: Set<string>
  query?: Set<string>
  skipUnknown?: boolean
  duration?: boolean
  transparentAll?: boolean
  assignments?: boolean
  attached?: RegExp
}

const WRAPPER_SPECS: Record<string, WrapperSpec> = {
  sudo: {
    valueFlags: new Set([
      '-u',
      '-g',
      '-p',
      '-C',
      '-e',
      '-h',
      '-D',
      '--user',
      '--group',
      '--prompt',
      '--host',
      '--chdir',
    ]),
    boolFlags: new Set(['-E', '-H', '-b', '-l', '-v', '-n', '-A', '-k', '-K', '-B', '--reset-timestamp']),
    interactive: new Set(['-i', '-s', '--login', '--shell']),
    skipUnknown: true,
  },
  timeout: {
    valueFlags: new Set(['-k', '--kill-after', '--signal', '-s']),
    boolFlags: new Set(['--preserve-status', '--foreground', '-v', '--verbose']),
    skipUnknown: true,
    duration: true,
  },
  nohup: { transparentAll: true },
  env: {
    valueFlags: new Set(['-u']),
    boolFlags: new Set(['-i', '-0', '-v']),
    assignments: true,
    skipUnknown: true,
  },
  command: { boolFlags: new Set(['-p']), query: new Set(['-v', '-V']) },
  exec: { boolFlags: new Set(['-l', '-c']), valueFlags: new Set(['-a']) },
  nice: { valueFlags: new Set(['-n', '--adjustment']) },
  time: {
    valueFlags: new Set(['-f', '-o', '--format', '--output']),
    boolFlags: new Set(['-p', '-a', '--append', '--portability', '--quiet']),
    skipUnknown: true,
  },
  stdbuf: {
    valueFlags: new Set(['-o', '-e', '-i', '--output', '--error', '--input']),
    attached: /^-[oei].{1,32}$/u,
  },
}
const TRANSPARENT_WRAPPERS = new Set(Object.keys(WRAPPER_SPECS))

/** 透明包装器的内层程序 token 索引（F-06, D5），或 -1（包装器按字面不可执行，
 * 已发出其 gap），或 -2（纯查询形式，如 `command -v x`）。 */
function wrapperUnwrap(name: string, args: Argv, options: CommandOptions, env: CommandEnv) {
  const spec = WRAPPER_SPECS[name]
  if (spec.transparentAll) return args.length > 0 ? 0 : -1
  let i = 0
  while (i < args.length) {
    const value = args[i]
    if (typeof value !== 'string') {
      env.gap('unmodeled-command', options.origin)
      return -1
    }
    if (spec.assignments && /^[A-Za-z_][A-Za-z_0-9]*=/u.test(value)) {
      i += 1
      continue
    }
    if (value === '--') {
      i += 1
      break
    }
    if (!value.startsWith('-') || value === '-') break
    if (spec.query?.has(value)) return -2
    if (spec.interactive?.has(value)) {
      env.gap('unmodeled-command', options.origin)
      return -1
    }
    if (spec.valueFlags?.has(value)) {
      i += 2
      continue
    }
    if (spec.attached?.test(value) || /^--[^=\s]+=/u.test(value) || /^-[a-z]\d/iu.test(value)) {
      i += 1
      continue
    }
    if (spec.boolFlags?.has(value)) {
      i += 1
      continue
    }
    if (spec.skipUnknown === true) {
      i += 1
      continue
    }
    env.gap('unmodeled-command', options.origin)
    return -1
  }
  if (spec.duration === true && i < args.length) i += 1
  return i
}

const CMD_SWITCH = /^[-/](?:c|k|d|a|u|q|v|x|t|e|r|s)(?::\S*)?$/iu

/** 提取 `cmd /c <text>` / `cmd /k <text>` 调用的载荷词，或在开关无法证明
 * 时返回 null（未知开关、非字面量 token 或无载荷）。`cmd /k <text>` 运行相同的
 * 正文并在之后保持交互，因此走相同的控制流分析；裸 `cmd /k` 无载荷，保持为 gap。
 * 由本地 `cmd` 入口与 `ssh host cmd /c …` 通道共享。 */
function cmdPayload(args: Argv) {
  let index = 0
  while (index < args.length) {
    const value = args[index]
    if (typeof value !== 'string') return null
    if (!/[-/]/u.test(value.charAt(0))) break
    if (!CMD_SWITCH.test(value)) return null
    index += 1
  }
  const payload = args.slice(index)
  if (payload.length === 0 || payload.some((value) => typeof value !== 'string')) return null
  return payload
}

// cmd.exe 控制流标记与删除族（DSR-032 决定 8）。词法器既不证明 `for`/`if` 正文，
// 也不证明 `%VAR%`/`!VAR!` 展开或脱字符转义，因此把控制流与位于命令位置的删除
// 混在一起的文本按范围确认，而不是静默放行。删除族绝不在文本任意位置匹配：
// 由 `echo`/`rem` 引导的片段携带数据，不是命令的词也不是删除。
const CMD_CONTROL_FLOW = /\b(?:for|if|start|call)\b|%[A-Za-z_][A-Za-z0-9_]*%|![A-Za-z_][A-Za-z0-9_]*!|\^|[()]/iu
const CMD_DELETE_FAMILY = new Set(['del', 'erase', 'rd', 'rmdir', 'move'])
/** 片段引导词：其后的词是数据，绝非命令。 */
const CMD_DATA_LEADERS = new Set(['echo', 'rem'])
/** 把命令位置交给其后词的 cmd 关键字。 */
const CMD_COMMAND_INTRODUCERS = new Set(['do', 'else'])
const CMD_DELETE_ANYWHERE = /(?:^|[^a-z0-9_])(?:del|erase|rd|rmdir|move)(?:[^a-z0-9_]|$)/iu
const CMD_CONTROL_FLOW_SCOPE_LIMIT = 200

/** 单个片段的引导词，已规范化：开头的 `@` 回显抑制前缀与紧贴的开关串
 * （`del/q`）都属于同一个命令词。 */
function cmdWord(raw: string) {
  const stripped = raw.replace(/^@+/u, '').toLowerCase()
  const slash = stripped.indexOf('/')
  return slash > 0 ? stripped.slice(0, slash) : stripped
}

/** 把 cmd.exe 文本切分为命令片段：未加引号的 `&`、`|` 或换行开启一条新命令；
 * 以 `^` 转义的字符是数据，双引号内的任何内容也是数据。括号不切分片段
 * （`echo` 分组直到其右括号都是数据），但它们在下方会开启一个命令位置。 */
function cmdSegments(text: string) {
  const segments = []
  let current = ''
  let quoted = false
  for (let index = 0; index < text.length; index++) {
    const ch = text[index]
    if (ch === '^') {
      index += 1 // 被转义的字符是字面量，绝不是分隔符
      current += ' '
      continue
    }
    if (ch === '"') {
      quoted = !quoted
      current += ch
      continue
    }
    if (!quoted && (ch === '&' || ch === '|' || ch === '\n' || ch === '\r')) {
      segments.push(current)
      current = ''
      continue
    }
    current += ch
  }
  segments.push(current)
  return segments
}

/** 在 `index` 处或之后读取一个区分引号的词：`{ word, next }`，或 null。 */
function cmdWordAt(segment: string, index: number) {
  let at = index
  while (at < segment.length && /\s/u.test(segment[at])) at += 1
  if (at >= segment.length) return null
  let word = ''
  let quoted = false
  while (at < segment.length) {
    const ch = segment[at]
    if (ch === '"') {
      quoted = !quoted
      at += 1
      continue
    }
    if (!quoted && /\s/u.test(ch)) break
    word += ch
    at += 1
  }
  return { word, next: at }
}

/** 紧接一个 `if` 条件之后的索引——`if [/i] [not] exist|defined|errorlevel|
 * cmdextversion <value>` 或 `if [/i] [not] <a>==<b>`——或在条件形状无法证明时
 * 返回 -1。其后的词是一个命令位置。 */
function cmdAfterIfCondition(segment: string, index: number) {
  let token = cmdWordAt(segment, index)
  if (token === null) return -1
  let head = cmdWord(token.word)
  if (head === '/i' || head === '-i') {
    token = cmdWordAt(segment, token.next)
    if (token === null) return -1
    head = cmdWord(token.word)
  }
  if (head === 'not') {
    token = cmdWordAt(segment, token.next)
    if (token === null) return -1
    head = cmdWord(token.word)
  }
  if (['exist', 'defined', 'errorlevel', 'cmdextversion'].includes(head)) {
    const value = cmdWordAt(segment, token.next)
    return value === null ? -1 : value.next
  }
  if (head.includes('==')) return token.next // `if "%x%"=="1" …`
  return -1
}

/** 紧接开启 `for` 正文的 `do` 之后的索引，或在正文边界无法证明时返回 -1。
 * for 头部自身不能包含未加引号的 `do` 词。 */
function cmdAfterForHeader(segment: string, index: number) {
  let at = index
  for (;;) {
    const token = cmdWordAt(segment, at)
    if (token === null) return -1
    if (cmdWord(token.word) === 'do') return token.next
    at = token.next
  }
}

/** 在 `index` 处或之后的下一个未加引号 `)` 的索引，或 -1。 */
function cmdGroupEnd(segment: string, index: number) {
  let quoted = false
  for (let at = index; at < segment.length; at++) {
    const ch = segment[at]
    if (ch === '"') {
      quoted = !quoted
      continue
    }
    if (!quoted && ch === ')') return at
  }
  return -1
}

/** 当该片段把删除族作为命令运行时为真。`echo`/`rem` 参数表内的词是数据；
 * 分组右括号 `)` 之后的下一个词又成为命令位置。 */
function cmdSegmentDeletesAtCommandPosition(segment: string) {
  let at = 0
  for (;;) {
    while (at < segment.length && (/\s/u.test(segment[at]) || segment[at] === '(' || segment[at] === ')')) at += 1
    const token = cmdWordAt(segment, at)
    if (token === null) return false
    const word = cmdWord(token.word)
    if (CMD_DATA_LEADERS.has(word)) {
      const end = cmdGroupEnd(segment, token.next)
      if (end < 0) return false // 该片段的剩余部分是 echo/rem 数据
      at = end + 1
      continue
    }
    if (word === 'if') {
      const next = cmdAfterIfCondition(segment, token.next)
      // 无法证明的条件使该片段的删除词处于未证明的控制流之下
      //（细化前的行为，作用于本片段）。
      if (next < 0) return CMD_DELETE_ANYWHERE.test(segment)
      at = next
      continue
    }
    if (word === 'for') {
      const body = cmdAfterForHeader(segment, token.next)
      if (body < 0) return false
      at = body
      continue
    }
    if (word === 'start' || word === 'call') {
      // `start [/switches] ["title"] <program>`、`call <label|program>`。
      at = token.next
      for (;;) {
        const operand = cmdWordAt(segment, at)
        if (operand === null) return false
        const lower = cmdWord(operand.word)
        if (word === 'start' && (lower === '' || lower.startsWith('/') || lower.startsWith('-'))) {
          at = operand.next
          continue
        }
        break
      }
      continue
    }
    if (CMD_COMMAND_INTRODUCERS.has(word)) {
      at = token.next
      continue
    }
    return CMD_DELETE_FAMILY.has(word)
  }
}

/** 当 cmd 文本把控制流与位于命令位置的删除混在一起时为真。 */
function cmdControlFlowDeletes(text: string) {
  for (const segment of cmdSegments(text)) {
    if (cmdSegmentDeletesAtCommandPosition(segment)) return true
  }
  return false
}

/** 为把控制流与位于命令位置的删除混在一起的 cmd 文本发出按范围确认的删除事实。
 * 已发出事实时返回 true；其他任何文本由调用方保留其自身的兜底。`options` 携带
 * 执行上下文，使 ssh 通道的载荷留在其自己的域内（D2）。 */
function emitCmdControlFlowDelete(text: string, options: CommandOptions, env: CommandEnv) {
  if (!(CMD_CONTROL_FLOW.test(text) && cmdControlFlowDeletes(text))) return false
  env.operation(
    'delete',
    {
      kind: 'unknown',
      reason: 'cmd-control-flow',
      knownScope: [text.slice(0, CMD_CONTROL_FLOW_SCOPE_LIMIT)],
    },
    options,
  )
  return true
}

/** `cmd /c <text>` / `cmd /k <text>`（来自 shell 层的 F-09..F-11 入口）：载荷被
 * 重新拼接为一条 cmd 命令行并送经受限 cmd 词法器。`/c` 与 `/k` 运行相同正文；
 * `/k` 只是让提示符保持打开。 */
function cmdCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  const payload = cmdPayload(args)
  if (payload === null) {
    env.gap('cmd-inline', options.origin)
    return
  }
  const text = payload.join(' ')
  // DSR-032 决定 8：控制流加删除族不能被词法器的 `cmd-inline` 缺口遮蔽。
  // 字面量（有界）文本是已知范围。
  if (emitCmdControlFlowDelete(text, options, env)) return
  resolveCmdText(
    text,
    { origin: options.origin, condition: options.condition },
    env as unknown as Parameters<typeof resolveCmdText>[2],
  )
}

/** cmd.exe 内置删除族（F-09/F-10）：`rmdir`/`rd` 与 `del`/`erase`，采用
 * `/` 开关语义。未知开关保持为 gap（D3）。 */
function cmdInline(name: string, args: Argv, options: CommandOptions, env: CommandEnv) {
  const delFamily = name === 'del' || name === 'erase'
  const paths = []
  let recursive = false
  let subDirs = false
  let unmodeled = false
  for (const value of args) {
    if (typeof value !== 'string') {
      unmodeled = true
      continue
    }
    if (value.startsWith('/')) {
      const flag = value.toLowerCase()
      if (flag === '/?') {
        env.gap('command-options', options.origin)
        return
      }
      if (flag === '/s') {
        subDirs = true
        if (!delFamily) recursive = true
        continue
      }
      if (delFamily ? ['/p', '/f', '/q', '/a'].includes(flag) || flag.startsWith('/a:') : flag === '/q') continue
      unmodeled = true
      continue
    }
    paths.push({ value, index: paths.length })
  }
  if (unmodeled) {
    env.gap('command-options', options.origin)
    return
  }
  if (paths.length === 0) return
  if (delFamily && subDirs) {
    env.operation(
      'delete',
      {
        kind: 'unknown',
        reason: 'cmd-del-recursive-match',
        knownScope: [
          `files matching ${paths.map(({ value }) => value).join(', ')} in the working directory tree (del /s)`,
        ],
      },
      options,
    )
    return
  }
  emitTargets(
    'delete',
    paths,
    {
      ...options,
      recursive,
      ...(delFamily && { patterns: args.map((value) => typeof value === 'string' && /[*?]/u.test(value)) }),
    },
    env,
  )
}

// --- 由 heredoc 喂入的 stdin 脚本 ----------------------------------------------

/** heredoc 可向其 stdin 喂入脚本的 POSIX shell 解释器。正文按最接近的受支持
 * 文法分析：bash 保留其方言，其余按 POSIX 方言（不受支持的构造保留为解析 gap，
 * 绝不臆测）。 */
const HEREDOC_SHELL_RECEIVERS = new Set(['bash', 'sh', 'dash', 'zsh', 'ksh'])

/** 当接收方 argv 让解释器从 stdin 读取脚本时为真：没有 `-c` 内联脚本
 * （可能聚簇）、也没有脚本文件操作数。其他选项保留；一个取值选项及其值
 * 在这里看起来像文件操作数，从而保守地为该调用保留旧的覆盖缺口行为。 */
function readsStdinScript(args: Argv) {
  for (let i = 0; i < args.length; i++) {
    const value = args[i]
    if (value === null || typeof value !== 'string') return false
    if (value === '--') return i === args.length - 1
    if (value.startsWith('-') && value !== '-') {
      if (/^-[a-z]*c/iu.test(value)) return false // 内联脚本模式：heredoc 保持为数据
      continue
    }
    return false // 裸词会是脚本文件
  }
  return true
}

/** 附加到 POSIX shell 解释器、且无内联脚本也无文件参数的 heredoc 就是该解释器
 * 从 stdin 读取的脚本，无论定界符是否加引号（定界符只改变变量求值，不改变文本
 * 被执行这一事实）。原始正文作为同域子单元分析。接收方选项语义仍留在调用上：
 * `-s` 是正文现在所证明的显式 stdin 脚本模式，登录/交互标志仍加载启动代码，
 * 其他任何内容保留为未建模选项（gap，无风险候选）。
 * 当 heredoc 正文被消费时返回 true。 */
function emitHeredocShellChild(
  name: string,
  args: Argv,
  options: CommandOptions,
  env: CommandEnv,
  context: CommandContext = options.context,
) {
  const heredocs = Array.isArray(options.heredocs) ? options.heredocs : []
  const bodies = heredocs.filter((entry) => typeof entry?.body === 'string' && entry.body !== '')
  if (bodies.length === 0 || !readsStdinScript(args)) return false
  for (const value of args) {
    if (typeof value !== 'string' || !value.startsWith('-') || value === '-') continue
    if (['--noprofile', '--norc', '-s'].includes(value)) continue
    if (['--login', '-l', '-i'].includes(value)) env.gap('shell-startup', options.origin)
    else env.gap('interpreter-options', options.origin)
  }
  env.child({
    source: { kind: 'inline', text: bodies.map((entry) => entry.body).join('\n') },
    language: name === 'bash' ? 'bash' : 'posix',
    context,
    condition: options.condition,
    origin: options.origin,
  })
  return true
}

// --- ssh 远程载荷 --------------------------------------------------------------

/** 取值的 OpenSSH 标志。短聚簇内的取值字母无法安全拆分，保留为未建模选项
 * （gap）。布尔集合只改变本地行为；`-t`/`-T` 只影响 TTY，绝不引入远程命令。 */
const SSH_VALUE_FLAGS = new Set([
  '-b',
  '-c',
  '-D',
  '-E',
  '-e',
  '-F',
  '-I',
  '-i',
  '-J',
  '-L',
  '-l',
  '-m',
  '-O',
  '-o',
  '-p',
  '-Q',
  '-R',
  '-S',
  '-w',
  '-W',
])
const SSH_BOOLEAN_FLAGS = new Set([
  '-4',
  '-6',
  '-A',
  '-a',
  '-B',
  '-C',
  '-f',
  '-G',
  '-g',
  '-K',
  '-k',
  '-M',
  '-N',
  '-n',
  '-q',
  '-s',
  '-T',
  '-t',
  '-v',
  '-x',
  '-X',
  '-Y',
  '-y',
])
const SSH_VALUE_LETTERS = new Set([...'bDEeFIiJLlmOopQRSwWc'])

/** 其载荷是另一种解释器方言的远程接收方（DSR-031 决定 2）。两种拼写都是
 * 远程侧的接收方字面身份，绝不从本地平台推断。 */
const SSH_POWERSHELL_RECEIVERS = new Set(['powershell', 'pwsh', 'powershell.exe', 'pwsh.exe'])
const SSH_CMD_RECEIVERS = new Set(['cmd', 'cmd.exe'])

/** DSR-032 决定 4（修订）：反向转发（`-R`）与 SOCKS（`-D`）是
 * unverified-effect 风险候选，以选项文本为范围。`-L`（本地转发）不在此列，
 * 保持为覆盖缺口。`-J`/`-o ProxyJump=…` 是普通的跳板机管理（两个参考项目都不拦截），
 * 因此也不产生风险候选。`-o ProxyCommand=<value>` 不被确认为隧道：其值是本地命令行，
 * 在这里以该单元上下文的 POSIX 文本分析，因此只上报该命令自身能证明的内容——
 * `ProxyCommand="nc %h %p"` 什么都证明不了（放行），`ProxyCommand='bash -c "rm -rf
 * /x"'` 就是它字面上的删除。隧道事实与远程命令分析相互独立，因此两者可以共存。 */
function emitSshTunnel(flag: string, value: string | null, options: CommandOptions, env: CommandEnv) {
  if (typeof value !== 'string') return
  if (flag === '-o') {
    const proxy = /^\s*proxy(command|jump)\s*=\s*(.*)$/iu.exec(value)
    if (proxy === null) return
    if (proxy[1].toLowerCase() === 'jump') return // 跳板机不留下本地影响
    if (proxy[2] === '') return
    // `%h`/`%p` 保持为字面量词：网络工具分析把它们当作操作数，
    // 因此普通的连接代理命令不产生事实。
    env.child({
      source: { kind: 'inline', text: proxy[2] },
      language: 'posix',
      context: options.context,
      condition: options.condition,
      origin: options.origin,
    })
    return
  }
  if (!['-R', '-D'].includes(flag)) return
  env.candidate(
    'unverified-effect',
    'ssh remote forwarding or SOCKS proxy could expose local services / tunnel traffic',
    [`ssh ${flag} ${value}`],
    options.origin,
  )
}

/** `ssh [options] <host> [command…]`：目标之后的一切都是在 `ssh` 域中执行的
 * 一条 POSIX shell 命令行；喂给 POSIX shell 接收方的 heredoc 是该 shell 的 stdin
 * 脚本，喂给裸 `ssh host` 的 heredoc 是该远程 shell 的 stdin 脚本。PowerShell/cmd
 * 接收方按其自身方言分析。无命令的主机以及每个未建模选项都保持为覆盖缺口（放行）。 */
function sshCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  let index = 0
  while (index < args.length) {
    const value = args[index]
    if (typeof value !== 'string') {
      env.gap('unmodeled-command', options.origin)
      return
    }
    if (value === '--') {
      index += 1
      break
    }
    if (value.startsWith('-') && value !== '-') {
      if (SSH_VALUE_FLAGS.has(value)) {
        if (index + 1 >= args.length) {
          env.gap('unmodeled-command', options.origin)
          return
        }
        emitSshTunnel(value, args[index + 1], options, env)
        index += 2
        continue
      }
      if (value.length > 2 && /^-[a-z]+$/iu.test(value)) {
        const letters = [...value.slice(1)]
        if (letters.some((letter) => SSH_VALUE_LETTERS.has(letter))) {
          env.gap('unmodeled-command', options.origin) // 聚簇中的取值字母无法安全拆分
          return
        }
        if (letters.every((letter) => SSH_BOOLEAN_FLAGS.has(`-${letter}`))) {
          index += 1
          continue
        }
        env.gap('unmodeled-command', options.origin)
        return
      }
      const attached = /^-([a-zA-Z])(\S+)$/u.exec(value)
      if (attached && SSH_VALUE_LETTERS.has(attached[1])) {
        emitSshTunnel(`-${attached[1]}`, attached[2], options, env)
        index += 1
        continue
      }
      if (value.length === 2 && SSH_BOOLEAN_FLAGS.has(value)) {
        index += 1
        continue
      }
      env.gap('unmodeled-command', options.origin)
      return
    }
    break
  }
  const destination = args[index]
  if (typeof destination !== 'string') {
    env.gap('unmodeled-command', options.origin)
    return
  }
  const rest = args.slice(index + 1)
  const receiver = rest[0]
  const loweredReceiver = typeof receiver === 'string' ? receiver.toLowerCase() : ''
  if (
    typeof receiver === 'string' &&
    HEREDOC_SHELL_RECEIVERS.has(receiver) &&
    emitHeredocShellChild(receiver, rest.slice(1), options, env, { domain: 'ssh', platform: 'linux' })
  )
    return
  // DSR-031 决定 2：远程 PowerShell 接收方把载荷按 PowerShell 分析。
  // 子单元只携带 ssh 域：`platform: 'win32'` 会让 `rm` 在可能于 Linux 上运行 pwsh 的
  // 远程上采用 Windows 别名与路径语义，因此删除保持为 `unknown` + knownScope，
  // 落在 `data.delete.dynamic` 下。
  if (SSH_POWERSHELL_RECEIVERS.has(loweredReceiver)) {
    wrapper('powershell', rest.slice(1), { ...options, context: { domain: 'ssh' } }, env)
    return
  }
  if (SSH_CMD_RECEIVERS.has(loweredReceiver)) {
    const payload = cmdPayload(rest.slice(1))
    if (payload === null) {
      env.gap('cmd-inline', options.origin)
      return
    }
    const text = payload.join(' ')
    // DSR-032 决定 8 也适用于 ssh cmd 通道；该事实保留 ssh 域，
    // 因此它绝不进入主机盘存。
    if (emitCmdControlFlowDelete(text, { ...options, context: { domain: 'ssh' } }, env)) return
    env.child({
      source: { kind: 'inline', text },
      language: 'cmd',
      context: { domain: 'ssh' },
      condition: options.condition,
      origin: options.origin,
    })
    return
  }
  // DSR-031 决定 1：`ssh host <<EOF`——裸目标加一个 heredoc 就是该远程 shell 的
  // stdin 脚本（未给出远程命令，因此接收语言为 posix）。两者都没有时，
  // 主机保持为覆盖缺口（放行）。
  if (rest.length === 0 && emitHeredocShellChild('posix', [], options, env, { domain: 'ssh', platform: 'linux' }))
    return
  if (rest.length === 0) {
    env.gap('unmodeled-command', options.origin)
    return
  }
  const literals = rest.filter((value) => typeof value === 'string')
  if (literals.length === 0) {
    env.gap('unmodeled-command', options.origin)
    return
  }
  if (literals.length < rest.length) env.gap('unmodeled-command', options.origin)
  // 拼接后的文本是远程 argv 的字面量剩余部分；本地 shell 操作符不可能出现在
  // 参数之间（它们根本到不了 ssh）。
  env.child({
    source: { kind: 'inline', text: literals.join(' ') },
    language: 'posix',
    context: { domain: 'ssh', platform: 'linux' },
    condition: options.condition,
    origin: options.origin,
  })
}

// --- 传输/监听工具：nc、ncat、socat、telnet（DSR-032 决定 3） --------------------

// 取值的 nc/ncat 短选项：`-e`/`-c` 是执行通道，其余只移动操作数位置，
// 自身绝不证明某个动作。
const NET_VALUE_LETTERS = new Set([...'ecwpsioxqTImMXW'])
const NET_BOOL_LETTERS = new Set([...'lkuvzdrnN'])
// 执行通道的长写法（`nc --exec`、`ncat --sh-exec`、`ncat --lua-exec`），
// 紧贴或分离。
const NET_EXEC_LONGS = new Set(['--exec', '--sh-exec', '--lua-exec'])

/** socat `FILE:`/`OPEN:`/`CREATE:` 地址的本地路径（在其 `,opt,…` 后缀之前），
 * 或当地址不属于这些种类时返回 null。 */
function socatAddressPath(address: string) {
  const colon = address.indexOf(':')
  if (colon <= 0) return null
  const kind = address.slice(0, colon).toLowerCase()
  if (!['file', 'open', 'create'].includes(kind)) return null
  const rest = address.slice(colon + 1)
  const comma = rest.indexOf(',')
  const value = comma < 0 ? rest : rest.slice(0, comma)
  return value === '' ? null : value
}

/** 网络类 socat 地址种类：`TCP:`/`UDP:`/`OPENSSL:`/`SOCKS:`/
 * `PROXY:`/`HTTP:` 及其 `4`/`6` 与 `-LISTEN`/`-CONNECT`/… 写法。没有这些的 socat
 * 调用连接两个本地端点，不把数据移出主机（DCG 的 `socat-relay` 与其
 * `socat STDIO UNIX-CONNECT:…` 放行一致）。 */
const SOCAT_NETWORK_ADDRESS =
  /^(?:openssl|socks4a?|socks5h?|socks|tcp|udp|proxy|http|https|sctp)(?:4|6)?(?:-[a-z]+)?(?:4|6)?:/iu

/** 当至少一个 socat 地址命名网络端点时为真。 */
function socatNetworkAddress(address: unknown) {
  return typeof address === 'string' && SOCAT_NETWORK_ADDRESS.test(address)
}

/** `nc`/`ncat`/`netcat`/`nc.traditional`/`socat`：执行通道
 *（`-e`/`-c`/`--exec`/`--sh-exec`/`--lua-exec`、socat `EXEC:`/`SYSTEM:` 地址）是
 * dynamic-execution 风险候选；socat 本地文件地址是读/写事实。普通监听/连接
 *（`nc -l 8080`、`nc host port`、`telnet host`、`socat -h`）不产生事实，保持为
 * 覆盖缺口（放行）。没有网络地址的 socat 调用（`socat EXEC:cat UNIX-CONNECT:/tmp/x`、
 * `socat STDIO UNIX-CONNECT:…`）仅限本地：不产生 EXEC 风险候选，也不产生文件事实。
 * stdin 上的重定向已由 shell 层的重定向事实覆盖。 */
function netToolCommand(name: string, args: Argv, options: CommandOptions, env: CommandEnv) {
  if (name === 'telnet') {
    env.gap('unmodeled-command', options.origin)
    return
  }
  const socat = name === 'socat'
  const addresses: { value: string; index: number }[] = []
  let execSeen = null
  let unmodeled = false
  for (let i = 0; i < args.length; i++) {
    const value = args[i]
    if (typeof value !== 'string') {
      unmodeled = true
      continue
    }
    if (value === '--') {
      for (let j = i + 1; j < args.length; j++) {
        const item = args[j]
        if (typeof item === 'string') addresses.push({ value: item, index: j })
        else unmodeled = true
      }
      break
    }
    if (value === '-') {
      addresses.push({ value, index: i })
      continue
    } // STDIO 地址 / 操作数
    if (value.startsWith('--')) {
      const eq = value.indexOf('=')
      const lower = (eq < 0 ? value : value.slice(0, eq)).toLowerCase()
      if (lower === '--help' || lower === '--version') {
        env.gap('unmodeled-command', options.origin)
        return
      }
      // `--exec`、`--sh-exec` 与 `--lua-exec` 都把套接字交给本地程序
      //（Gnu netcat / Nmap ncat 写法），紧贴或分离。
      if (!socat && NET_EXEC_LONGS.has(lower)) {
        const program = eq < 0 ? args[i + 1] : value.slice(eq + 1)
        if (eq < 0) i += 1
        if (typeof program === 'string' && program !== '') execSeen = { flag: lower, program }
        else unmodeled = true
        continue
      }
      continue // 其他长开关；本范围不需要 socat 长选项
    }
    if (value.startsWith('-') && value.length > 1) {
      let advance = 1
      for (let k = 1; k < value.length; k++) {
        const letter = value[k]
        if (!socat && (letter === 'e' || letter === 'c')) {
          const attached = value.slice(k + 1)
          const program = attached !== '' ? attached : args[i + 1]
          if (attached === '') advance = 2
          if (typeof program === 'string') execSeen = { flag: `-${letter}`, program }
          else unmodeled = true
          break // 取值字母结束聚簇
        }
        if (NET_VALUE_LETTERS.has(letter)) {
          if (value.slice(k + 1) === '') advance = 2
          break
        }
        if (!NET_BOOL_LETTERS.has(letter)) unmodeled = true
      }
      i += advance - 1
      continue
    }
    addresses.push({ value, index: i })
  }
  if (socat) {
    // 两端都是本地：没有网络对端，因此没有执行通道，也没有要上报的出站文件读取
    //（放行，下方为 gap）。
    if (!addresses.some((address) => socatNetworkAddress(address.value))) {
      env.gap(unmodeled ? 'command-options' : 'unmodeled-command', options.origin)
      return
    }
    for (const address of addresses) {
      if (/exec:/iu.test(address.value) || /system:/iu.test(address.value)) {
        env.candidate(
          'dynamic-execution',
          'socat executes a program over the connection',
          [`socat ${address.value}`],
          options.origin,
        )
      }
    }
    for (const address of addresses) {
      const local = socatAddressPath(address.value)
      if (local === null) continue
      const kind = address.value.slice(0, address.value.indexOf(':')).toLowerCase()
      emitTargets(
        kind === 'create' ? 'write-content' : 'read-content',
        [{ value: local, index: address.index }],
        options,
        env,
      )
    }
  } else if (execSeen !== null) {
    env.candidate(
      'dynamic-execution',
      `${name} executes a program over the connection`,
      [`${name} ${execSeen.flag} ${execSeen.program}`],
      options.origin,
    )
  }
  env.gap(unmodeled ? 'command-options' : 'unmodeled-command', options.origin)
}

// --- awk system() 载荷 ----------------------------------------------------------

/** 提取 awk 程序中每个 `system("…")` 调用的字面量实参。awk 字符串字面量与注释
 * 从不执行，因此在匹配前跳过；只有双引号的 awk 字符串实参是字面量。未闭合的
 * 字符串、非字符串实参或拼接实参都是动态的。 */
function awkSystemPrograms(program: string) {
  const literal = []
  let dynamic = false
  const isSpace = (ch: string) => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n'
  let i = 0
  while (i < program.length) {
    const ch = program[i]
    if (ch === '#') {
      while (i < program.length && program[i] !== '\n') i += 1
      continue
    }
    if (ch === '"') {
      i += 1
      while (i < program.length && program[i] !== '"') {
        if (program[i] === '\\') i += 1
        i += 1
      }
      i += 1
      continue
    }
    if ((i === 0 || !/[A-Za-z0-9_$]/u.test(program[i - 1])) && /^system\s*\(/u.test(program.slice(i))) {
      let j = i + program.slice(i).match(/^system\s*\(/u)![0].length
      while (j < program.length && isSpace(program[j])) j += 1
      if (program[j] !== '"') {
        dynamic = true
        i = j
        continue
      }
      j += 1
      let text = ''
      let closed = false
      while (j < program.length) {
        const c = program[j]
        if (c === '\\') {
          const next = program[j + 1]
          if (next === undefined) break
          text += next === 'n' ? '\n' : next === 't' ? '\t' : next === 'r' ? '\r' : next
          j += 2
          continue
        }
        if (c === '"') {
          closed = true
          j += 1
          break
        }
        text += c
        j += 1
      }
      if (!closed) {
        dynamic = true
        i = j
        continue
      }
      while (j < program.length && (program[j] === ' ' || program[j] === '\t')) j += 1
      if (program[j] !== ')') {
        dynamic = true
        i = j
        continue
      } // 拼接或表达式实参
      if (text !== '') literal.push(text)
      i = j + 1
      continue
    }
    i += 1
  }
  return { literal, dynamic }
}

/** `awk '…system("cmd")…'`：该字符串字面量是通过 /bin/sh 在同一执行域中执行的
 * shell 命令行。非字面量的 `system()` 实参是既定的 dynamic-execution 风险候选。
 * awk 语言表面本身保持为 unmodeled-command 覆盖缺口（部分覆盖）。 */
function awkCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  let program
  for (let i = 0; i < args.length; i++) {
    const value = args[i]
    if (typeof value !== 'string') break
    if (value.startsWith('-') && value !== '-') {
      if (/^-[fFvme]$/u.test(value)) {
        i += 1
        continue
      } // 取值的短选项
      continue // 紧贴或聚簇的选项在这里无法隐藏程序词
    }
    if (value === '--') {
      program = args[i + 1]
      break
    }
    program = value
    break
  }
  env.gap('unmodeled-command', options.origin)
  if (typeof program !== 'string' || program === '') return
  const { literal, dynamic } = awkSystemPrograms(program)
  if (dynamic)
    env.candidate('dynamic-execution', 'Dynamic system() argument was not analyzed', undefined, options.origin)
  for (const text of literal) {
    env.child({
      source: { kind: 'inline', text },
      language: 'posix',
      context: options.context,
      condition: options.condition,
      origin: options.origin,
    })
  }
}

// --- tar --remove-files（归档后删除源文件） -----------------------------------

const TAR_BOOLEAN_LETTERS = new Set([...'czjJtxvprukaihlmnMSsUVwWyZPGqABOo'])
const TAR_VALUE_LETTERS = new Set([...'fbCTKXLgF'])
const TAR_BOOLEAN_LONGS = new Set([
  '--create',
  '--gzip',
  '--verbose',
  '--list',
  '--extract',
  '--get',
  '--bzip2',
  '--xz',
  '--zstd',
  '--lzma',
  '--lzop',
  '--compress',
  '--totals',
  '--dereference',
  '--one-file-system',
  '--same-permissions',
  '--absolute-names',
  '--no-recursion',
])

/** `tar … --remove-files`：归档之后删除所命名的源成员。目录成员（带尾部分隔符）
 * 递归删除；无法完整解释的成员列表（未知选项、动态操作数）把可见成员保留为
 * 已知范围。`-C/--directory` 累积地重定位成员解析基目录（DSR-031 决定 4）：
 * 成员按其出现时生效的目录解析；无法证明的 `-C` 值（动态值或无可用 cwd 的相对值）
 * 使该成员的目标保持 unknown 并带非空已知范围。不带 `--remove-files` 时，
 * 该调用保持既有的 unmodeled-command 覆盖缺口。
 *
 * DSR-032：`tar --delete -f <archive> <members…>`（GNU tar）删除归档内部的条目，
 * 不可逆且在文件系统上不命名任何东西。归档与成员模式是一次已确认动态删除的已知
 * 范围；缺失归档或成员列表是用法错误（gap）。 */
function tarCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  const api = options.context?.platform === 'win32' ? path.win32 : path.posix
  let removeFiles = false
  let deleteEntries = false
  let archiveNamed = false
  let archivePath
  let filesFrom = false
  let unmodeled = false
  let sawDirectory = false
  let base: string | null | undefined
  const positionals: Operand[] = []
  const member = (value: string | null, index: number) => {
    const entry: Operand = { value, index }
    if (sawDirectory) entry.base = base
    positionals.push(entry)
  }
  const applyDirectory = (value: string | null | undefined) => {
    if (!sawDirectory) {
      sawDirectory = true
      base =
        typeof options.context?.cwd === 'string' && api.isAbsolute(options.context.cwd)
          ? api.normalize(options.context.cwd)
          : null
    }
    if (typeof value !== 'string' || value === '') {
      base = null
      return
    }
    if (api.isAbsolute(value)) {
      base = api.normalize(value)
      return
    }
    base = base == null ? null : api.normalize(api.resolve(base, value))
  }
  let i = 0
  while (i < args.length) {
    const value = args[i]
    if (typeof value !== 'string') {
      member(null, i)
      i += 1
      continue
    }
    if (value === '--') {
      for (let j = i + 1; j < args.length; j++) member(args[j], j)
      break
    }
    if (value.startsWith('--')) {
      const eq = value.indexOf('=')
      const name = eq < 0 ? value : value.slice(0, eq)
      if (name === '--remove-files') removeFiles = true
      // GNU tar `--delete`：从归档中删除条目（不把任何源成员从文件系统移除，
      // 这正是它在下方成为独立事实的原因）。
      else if (name === '--delete') deleteEntries = true
      else if (name === '--directory') {
        applyDirectory(eq < 0 ? args[i + 1] : value.slice(eq + 1))
        if (eq < 0) i += 1
      } else if (name === '--file') {
        archiveNamed = true
        archivePath = eq < 0 ? args[i + 1] : value.slice(eq + 1)
        if (eq < 0) i += 1 // 归档路径是下一个参数
      } else if (name === '--files-from' || name === '--exclude-from') {
        filesFrom = name === '--files-from'
        if (eq < 0) i += 1
      } else if (!TAR_BOOLEAN_LONGS.has(name)) unmodeled = true
      i += 1
      continue
    }
    // GNU 旧式风格：`tar cf out.tgz src/`——开头全字母的词是一个聚簇。
    const isCluster =
      (value.startsWith('-') && value !== '-' && !value.startsWith('--')) || (i === 0 && /^[a-zA-Z]+$/u.test(value))
    if (!isCluster) {
      member(value, i)
      i += 1
      continue
    }
    const letters = value.startsWith('-') ? value.slice(1) : value
    let advance = i + 1
    for (let k = 0; k < letters.length; k++) {
      const letter = letters[k]
      if (letter === 'C') {
        const attached = letters.slice(k + 1)
        if (attached !== '') applyDirectory(attached)
        else if (advance < args.length) {
          applyDirectory(args[advance])
          advance += 1
        } else applyDirectory(undefined)
        break // 聚簇在其取值字母处结束
      }
      if (letter === 'f') {
        archiveNamed = true
        if (letters.slice(k + 1) !== '') archivePath = letters.slice(k + 1)
        else if (advance < args.length && typeof args[advance] === 'string') {
          archivePath = args[advance]
          advance += 1
        } else unmodeled = true
        break // 聚簇在其取值字母处结束
      }
      if (letter === 'T') {
        filesFrom = true
        if (letters.slice(k + 1) === '' && advance < args.length && typeof args[advance] === 'string') advance += 1
        else if (letters.slice(k + 1) === '') unmodeled = true
        break // 聚簇在其取值字母处结束
      }
      if (TAR_VALUE_LETTERS.has(letter)) {
        if (letters.slice(k + 1) === '') {
          if (advance < args.length && typeof args[advance] === 'string') advance += 1
          else unmodeled = true
        }
        break // 聚簇在其取值字母处结束
      }
      if (!TAR_BOOLEAN_LETTERS.has(letter)) unmodeled = true
    }
    i = advance
  }
  // DSR-032：`tar --delete -f <archive> <members…>` 移除归档条目。归档名与成员模式
  // 是已知范围；没有字面量归档（`-f/--file` 的值）或没有成员都是用法错误（gap）。
  if (deleteEntries) {
    if (typeof archivePath !== 'string' || archivePath === '' || positionals.length === 0) {
      env.gap('command-options', options.origin)
      return
    }
    env.operation(
      'delete',
      {
        kind: 'unknown',
        reason: 'archive-entry-delete',
        knownScope: [
          archivePath,
          ...positionals.map(({ value }) => (typeof value === 'string' ? value : '(unresolved member)')),
        ],
      },
      options,
    )
    return
  }
  if (!removeFiles) {
    env.gap('unmodeled-command', options.origin)
    return
  }
  const sources = archiveNamed ? positionals : positionals.slice(1)
  // 成员列表本身来自文件（-T/--files-from）：可见操作数不能代之
  //（find 的动态基目录层级）。
  if (filesFrom) {
    env.gap('command-options', options.origin)
    env.candidate(
      'unverified-effect',
      'tar --remove-files member list could not be enumerated: it is read from a file',
      undefined,
      options.origin,
    )
    return
  }
  if (unmodeled || sources.length === 0) {
    env.gap('command-options', options.origin)
    if (sources.length === 0) return
    // 删除按命令形状证明；可见成员保留为已知范围
    //（与无法证明的 find 谓词处理相同）。
    env.operation(
      'delete',
      {
        kind: 'unknown',
        reason: 'tar-remove-files-members',
        knownScope: [
          ...sources.filter((source) => typeof source.value === 'string').map(({ value }) => value),
          'tar --remove-files (member list not fully interpretable)',
        ],
      },
      options,
    )
    return
  }
  for (const source of sources) {
    const dirLike = typeof source.value === 'string' && /[\\/]$/u.test(source.value)
    const glob = typeof source.value === 'string' && /[*?[]/u.test(source.value)
    // GNU tar 即使没有尾部分隔符也会递归移除已归档的目录（`--no-recursion` 除外），
    // 因此每个成员事实都是递归的。尾部分隔符保留精确的子树形状；含糊的成员保持
    // exact，由证据层把文件（一个条目）与目录（因 recursive === true 而被遍历）拆分。
    const memberOptions = { ...options, recursive: true, ...(dirLike ? {} : { exactRecursive: true }) }
    if (source.base === undefined) {
      emitTargets('delete', [source], { ...memberOptions, ...(glob && { patterns: [true] }) }, env)
      continue
    }
    if (typeof source.value !== 'string') {
      env.operation(
        'delete',
        {
          kind: 'unknown',
          reason: 'tar-remove-files-directory',
          knownScope: ['tar --remove-files (member path not provable)'],
        },
        { ...options, recursive: true },
      )
      continue
    }
    if (source.base === null) {
      env.operation(
        'delete',
        {
          kind: 'unknown',
          reason: 'tar-remove-files-directory',
          knownScope: [`${source.value} (relative to an unprovable -C directory)`, 'tar --remove-files'],
        },
        { ...options, recursive: true },
      )
      continue
    }
    const resolved = api.isAbsolute(source.value) ? api.normalize(source.value) : api.resolve(source.base, source.value)
    emitTargets(
      'delete',
      [{ value: resolved, index: source.index }],
      {
        ...memberOptions,
        ...(glob && { patterns: [true] }),
      },
      env,
    )
  }
}

// --- 先归档后删除：7z -sdel 与 zip -m（DSR-031 决定 4） ----------------------

const ZIP_VALUE_SHORT = new Set(['x', 'i', 'P', 'b', 'n', 't', 'O', 'Z'])
const ZIP_BOOL_SHORT = new Set([...'qvjkJlLDFSTUXyzosugh2345890A'])
const ZIP_VALUE_LONG = new Set([
  '--password',
  '--temp-path',
  '--suffixes',
  '--include',
  '--exclude',
  '--output-file',
  '--unzip-command',
  '--level',
  '--compression-method',
])
const ZIP_BOOL_LONG = new Set([
  '--recurse-paths',
  '--recurse-paths-symlinks',
  '--junk-paths',
  '--junk-symlinks',
  '--symlinks',
  '--quiet',
  '--verbose',
  '--display-counts',
  '--latest-time',
  '--grow',
  '--filesync',
  '--test',
  '--show-files',
])

/** 单个归档工具的源成员删除（由 7z -sdel / zip -m 共享，与 `tar --remove-files`
 * 同级）。字面量成员被删除；动态成员或通配符成员保持删除已证明，但目标为 unknown
 * 并带非空已知范围（无范围的 unknown 会拒绝而非确认）。`archiveDefaultsRecursive`
 * 标记默认递归进入目录成员的工具（7-Zip）：这些事实是递归的，成员保留为 EXACT 目标，
 * 证据层把文件计为一个条目、把目录遍历。zip 保留显式 `-r`/尾部分隔符行为。 */
function emitArchivedSourceDeletes(
  sources: Operand[],
  {
    recurse,
    tool,
    options,
    env,
    archiveDefaultsRecursive = false,
  }: { recurse: boolean; tool: string; options: CommandOptions; env: CommandEnv; archiveDefaultsRecursive?: boolean },
) {
  const alwaysRecursive = archiveDefaultsRecursive === true
  for (const source of sources) {
    const dirLike = typeof source.value === 'string' && /[\\/]$/u.test(source.value)
    const recursive = alwaysRecursive || recurse || dirLike
    const memberOptions = { ...options, recursive, ...(alwaysRecursive ? { exactRecursive: true } : {}) }
    if (typeof source.value !== 'string') {
      env.operation(
        'delete',
        {
          kind: 'unknown',
          reason: 'archive-source-members',
          knownScope: [`${tool} (member path not provable)`],
        },
        memberOptions,
      )
      continue
    }
    if (/[*?[]/u.test(source.value)) {
      env.operation(
        'delete',
        {
          kind: 'unknown',
          reason: 'archive-source-members',
          knownScope: [`${tool} ${source.value}`, 'member set cannot be enumerated'],
        },
        memberOptions,
      )
      continue
    }
    emitTargets('delete', [source], memberOptions, env)
  }
}

/** `7z a -sdel …`：压缩之后删除源成员。每个 7-Zip 开关都把值紧贴携带（`-mx=9`、
 * `-oDIR`、`-x!…`），因此开关绝不消耗下一个 token；第一个位置参数是归档名，其余是
 * 成员。不带 `-sdel` 时该调用保持为覆盖缺口。
 *
 * DSR-032：`7z d <archive> <members…>` 删除归档内部的条目。归档与成员模式是一次
 * 已确认动态删除的已知范围；缺失归档或成员列表是用法错误（gap）。其他子命令，
 * 以及不带 `-sdel` 的 `7z a`，保持覆盖缺口。 */
function sevenZipCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  const sub = typeof args[0] === 'string' ? args[0].toLowerCase() : ''
  if (sub !== 'a' && sub !== 'd') {
    env.gap('unmodeled-command', options.origin)
    return
  }
  let deleteAfter = false
  const positionals = []
  for (let i = 1; i < args.length; i++) {
    const value = args[i]
    if (typeof value !== 'string') {
      positionals.push({ value: null, index: i })
      continue
    }
    if (value === '--') {
      for (let j = i + 1; j < args.length; j++) positionals.push({ value: args[j], index: j })
      break
    }
    if (value.startsWith('-') && value !== '-') {
      if (value.toLowerCase() === '-sdel') deleteAfter = true
      // 其他每个 7-Zip 开关都把值紧贴携带（`-mx=9`、`-oDIR`、`-x!…`、`-r`），
      // 因此开关绝不消耗下一个 token。
      continue
    }
    positionals.push({ value, index: i })
  }
  if (sub === 'd') {
    const archive = positionals[0]
    const members = positionals.slice(1)
    if (typeof archive?.value !== 'string' || archive.value === '' || members.length === 0) {
      env.gap('command-options', options.origin)
      return
    }
    env.operation(
      'delete',
      {
        kind: 'unknown',
        reason: 'archive-entry-delete',
        knownScope: [
          archive.value,
          ...members.map(({ value }) => (typeof value === 'string' ? value : '(unresolved member)')),
        ],
      },
      options,
    )
    return
  }
  if (!deleteAfter) {
    env.gap('unmodeled-command', options.origin)
    return
  }
  const sources = positionals.slice(1)
  if (sources.length === 0) {
    env.gap('command-options', options.origin)
    return
  }
  // 7-Zip 即使不带 `-r` 也会递归删除已归档的目录。
  emitArchivedSourceDeletes(sources, {
    recurse: true,
    tool: '7z a -sdel',
    options,
    env,
    archiveDefaultsRecursive: true,
  })
}

/** `zip -m/--move`：归档创建会在成功写入之后移动（删除）源成员。不带 `-m/--move`
 * 的普通 zip 调用保持为 gap；第一个位置参数是归档名，其余是成员。 */
function zipCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  let move = false
  let recurse = false
  let fromFile = false
  let deleteEntries = false
  const positionals = []
  for (let i = 0; i < args.length; i++) {
    const value = args[i]
    if (typeof value !== 'string') {
      positionals.push({ value: null, index: i })
      continue
    }
    if (value === '--') {
      for (let j = i + 1; j < args.length; j++) positionals.push({ value: args[j], index: j })
      break
    }
    if (value.startsWith('--')) {
      const eq = value.indexOf('=')
      const name = eq < 0 ? value : value.slice(0, eq)
      if (name === '--move') {
        move = true
        continue
      }
      // DSR-032 决定 6：`--delete` 移除归档条目。
      if (name === '--delete') {
        deleteEntries = true
        continue
      }
      if (ZIP_VALUE_LONG.has(name)) {
        if (eq < 0) i += 1
        continue
      }
      if (ZIP_BOOL_LONG.has(name)) continue
      env.gap('unmodeled-command', options.origin)
      return
    }
    if (value.startsWith('-') && value !== '-') {
      for (let k = 1; k < value.length; k++) {
        const letter = value[k]
        if (letter === 'm') {
          move = true
          continue
        }
        // DSR-032 决定 6：GNU zip `-d` 从归档中删除条目。
        if (letter === 'd') {
          deleteEntries = true
          continue
        }
        if (letter === 'r' || letter === 'R') {
          recurse = true
          continue
        }
        if (letter === '@') {
          fromFile = true
          break
        }
        if (ZIP_VALUE_SHORT.has(letter)) {
          if (k === value.length - 1) i += 1
          break
        }
        if (ZIP_BOOL_SHORT.has(letter)) continue
        env.gap('unmodeled-command', options.origin)
        return
      }
      continue
    }
    positionals.push({ value, index: i })
  }
  // DSR-032 决定 6：`zip -d <archive> <members…>` 不可逆地丢弃归档条目。
  // 归档与成员模式是已知范围；缺失归档或成员列表是用法错误（gap，无事实）。
  if (deleteEntries) {
    const archive = positionals[0]
    const members = positionals.slice(1)
    if (typeof archive?.value !== 'string' || archive.value === '' || members.length === 0) {
      env.gap('command-options', options.origin)
      return
    }
    env.operation(
      'delete',
      {
        kind: 'unknown',
        reason: 'zip-entry-delete',
        knownScope: [
          archive.value,
          ...members.map(({ value }) => (typeof value === 'string' ? value : '(unresolved member)')),
        ],
      },
      options,
    )
    return
  }
  if (!move) {
    env.gap('unmodeled-command', options.origin)
    return
  }
  if (fromFile) {
    env.gap('command-options', options.origin)
    env.candidate(
      'unverified-effect',
      'zip --move source list could not be enumerated: it is read from a file',
      undefined,
      options.origin,
    )
    return
  }
  const sources = positionals.slice(1)
  if (sources.length === 0) {
    env.gap('command-options', options.origin)
    return
  }
  emitArchivedSourceDeletes(sources, { recurse, tool: 'zip --move', options, env })
}

// --- docker run/exec 载荷（DSR-031 决定 10） ---------------------------------

const DOCKER_RUN_VALUE_SHORT = new Set(['v', 'p', 'e', 'w', 'u', 'm', 'l', 'h', 'a', 'c'])
const DOCKER_RUN_BOOL_SHORT = new Set(['d', 'i', 't', 'P'])
const DOCKER_RUN_VALUE_LONG = new Set([
  '--volume',
  '--mount',
  '--publish',
  '--env',
  '--env-file',
  '--workdir',
  '--name',
  '--network',
  '--net',
  '--user',
  '--entrypoint',
  '--device',
  '--cap-add',
  '--cap-drop',
  '--security-opt',
  '--label',
  '--label-file',
  '--memory',
  '--memory-swap',
  '--memory-reservation',
  '--cpus',
  '--restart',
  '--platform',
  '--ulimit',
  '--add-host',
  '--dns',
  '--dns-search',
  '--dns-option',
  '--log-driver',
  '--log-opt',
  '--tmpfs',
  '--ipc',
  '--pid',
  '--uts',
  '--cgroupns',
  '--hostname',
  '--gpus',
  '--group-add',
  '--shm-size',
  '--sysctl',
  '--stop-signal',
  '--stop-timeout',
  '--cidfile',
  '--attach',
  '--blkio-weight',
  '--cpu-shares',
  '--cpu-quota',
  '--cpuset-cpus',
  '--cpuset-mems',
  '--pids-limit',
  '--ip',
  '--mac-address',
  '--expose',
  '--link',
  '--volumes-from',
  '--device-cgroup-rule',
  '--runtime',
  '--isolation',
  '--userns',
  '--annotation',
])
const DOCKER_RUN_BOOL_LONG = new Set([
  '--detach',
  '--interactive',
  '--tty',
  '--rm',
  '--privileged',
  '--init',
  '--read-only',
  '--oom-kill-disable',
  '--no-healthcheck',
  '--tls',
  '--tlsverify',
  '--disable-content-trust',
  '--sig-proxy',
  '--publish-all',
])
const DOCKER_EXEC_VALUE_SHORT = new Set(['e', 'u', 'w'])
const DOCKER_EXEC_BOOL_SHORT = new Set(['d', 'i', 't'])
const DOCKER_EXEC_VALUE_LONG = new Set(['--env', '--env-file', '--user', '--workdir', '--detach-keys'])
const DOCKER_EXEC_BOOL_LONG = new Set(['--detach', '--interactive', '--tty', '--privileged'])

/** 仅当 `-v/--volume` 值的源是主机路径时，它才命名一个 HOST 绑定
 *（`/x`、`./x`、`../x`、`~/x`、Windows 盘符路径）。命名卷或匿名卷
 *（`vol:/data`、`/data`）绝不暴露主机文件系统。动态值被视为可能的绑定
 *（分析其载荷而不是静默放行）。 */
function dockerVolumeBinds(value: unknown) {
  if (typeof value !== 'string') return true
  const colon = value.indexOf(':')
  if (colon < 0) return false // 匿名卷（`/data`）或空源
  let source = value.slice(0, colon)
  if (/^[A-Za-z]$/u.test(source) && /^[A-Za-z]:[\\/]/u.test(value)) {
    const second = value.indexOf(':', 2)
    source = second < 0 ? value : value.slice(0, second)
    return path.win32.isAbsolute(source)
  }
  return source.startsWith('/') || source.startsWith('.') || source === '~' || source.startsWith('~/')
}

/** `--mount` 在 `type=bind` 时暴露主机状态，或用于任何带源、且类型不是
 * `volume`/`tmpfs` 的规格。动态规格保持为可能的绑定。 */
function dockerMountBinds(value: unknown) {
  if (typeof value !== 'string') return true
  const fields = new Map()
  for (const part of value.split(',')) {
    const eq = part.indexOf('=')
    if (eq < 0) fields.set(part.trim().toLowerCase(), '')
    else fields.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1))
  }
  const type = (fields.get('type') ?? '').toLowerCase()
  if (type === 'bind') return true
  if (type === 'volume' || type === 'tmpfs') return false
  const source = fields.get('source') ?? fields.get('src')
  return typeof source === 'string' && source !== ''
}

/** DSR-031 决定 10 + 设备修正：只有可能触及主机状态的 `docker run|exec`
 *（主机绑定挂载、`--device`、`--privileged`）才在 `container` 域中分析其载荷。
 * 没有这类触发时载荷无法到达主机路径，因此不发出事实，普通运行保持放行。
 * 未知的 `--opt=value` 不会消耗下一个 token，因此继续扫描；未知的裸长选项标记
 * 载荷边界不可证明——若已检测到主机暴露，该调用携带 unverified-effect 风险候选
 *（确认，绝不静默放行）外加覆盖缺口。 */
function dockerPayloadCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  const sub = typeof args[0] === 'string' ? args[0] : ''
  if (sub !== 'run' && sub !== 'exec') return false
  const run = sub === 'run'
  const valueLong = run ? DOCKER_RUN_VALUE_LONG : DOCKER_EXEC_VALUE_LONG
  const boolLong = run ? DOCKER_RUN_BOOL_LONG : DOCKER_EXEC_BOOL_LONG
  const valueShort = run ? DOCKER_RUN_VALUE_SHORT : DOCKER_EXEC_VALUE_SHORT
  const boolShort = run ? DOCKER_RUN_BOOL_SHORT : DOCKER_EXEC_BOOL_SHORT
  let privileged = false
  let hostAccess = false
  let unmodeled = false
  let i = 1
  while (i < args.length) {
    const value = args[i]
    if (typeof value !== 'string') {
      unmodeled = true
      i += 1
      continue
    }
    if (value === '--') {
      i += 1
      break
    }
    if (!value.startsWith('-') || value === '-') break
    if (value.startsWith('--')) {
      const eq = value.indexOf('=')
      const name = (eq < 0 ? value : value.slice(0, eq)).toLowerCase()
      const attached = eq < 0 ? undefined : value.slice(eq + 1)
      if (name === '--privileged') {
        privileged = true
        i += 1
        continue
      }
      if (run && name === '--volume') {
        if (dockerVolumeBinds(attached === undefined ? args[i + 1] : attached)) hostAccess = true
        if (attached === undefined) i += 1
        i += 1
        continue
      }
      if (run && name === '--mount') {
        if (dockerMountBinds(attached === undefined ? args[i + 1] : attached)) hostAccess = true
        if (attached === undefined) i += 1
        i += 1
        continue
      }
      if (name === '--device') {
        hostAccess = true
        if (attached === undefined) i += 1
        i += 1
        continue
      }
      if (valueLong.has(name)) {
        if (attached === undefined) i += 1
        i += 1
        continue
      }
      if (boolLong.has(name)) {
        i += 1
        continue
      }
      // 未知选项：`--opt=value` 无歧义且被跳过；裸的未知选项可能消耗下一个
      // token，因此载荷边界不可证明。
      if (attached === undefined) unmodeled = true
      i += 1
      continue
    }
    let advance = 1
    for (let k = 1; k < value.length; k++) {
      const letter = value[k]
      const rawAttached = value.slice(k + 1)
      const hadEquals = rawAttached.startsWith('=')
      const attached = hadEquals ? rawAttached.slice(1) : rawAttached
      if (run && letter === 'v') {
        const volume = attached !== '' || hadEquals ? attached : args[i + 1]
        if (!hadEquals && attached === '' && typeof args[i + 1] === 'string') advance = 2
        if (dockerVolumeBinds(volume)) hostAccess = true
        break
      }
      if (valueShort.has(letter)) {
        if (!hadEquals && attached === '' && typeof args[i + 1] === 'string') advance = 2
        break
      }
      if (boolShort.has(letter)) continue
      unmodeled = true
      break
    }
    i += advance
  }
  if (unmodeled) {
    env.gap('unmodeled-command', options.origin)
    if (hostAccess || privileged) {
      env.candidate(
        'unverified-effect',
        'docker run options could not be fully interpreted; a host bind mount may be present',
        ['docker run (payload boundary not provable)'],
        options.origin,
      )
    }
    return true
  }
  if (i >= args.length || typeof args[i] !== 'string') {
    env.gap('unmodeled-command', options.origin)
    return true
  }
  // `run`：镜像名；`exec`：容器名。载荷在其之后开始。
  const payload = args.slice(i + 1)
  const triggered = run ? hostAccess || privileged : privileged
  if (!triggered) return true
  if (payload.length === 0) {
    env.gap('unmodeled-command', options.origin)
    return true
  }
  if (typeof payload[0] !== 'string') {
    env.gap('unmodeled-command', options.origin)
    return true
  }
  env.child({
    source: { kind: 'argv', executable: payload[0], args: payload.slice(1) },
    language: 'unknown',
    context: { domain: 'container' },
    condition: options.condition,
    origin: options.origin,
  })
  return true
}

// --- 原始存储擦除/分区工具 ------------------------------------------------------

/** 一条原始存储变更事实，与 `dd`/`mkfs` 同一通道：设备操作数保持为可枚举路径
 *（{kind:'exact'} 加声明的 deviceMutation），因此证据层能解析它——包括 cwd 相对
 * 形式——并且仅当只读探测证明是真实硬件时才授予 `catastrophic.device`。完全无法
 * 命名主机设备路径的选择器保留 storage-selector 形状，并携带 unverified-effect
 * 风险候选：不可逆的设备擦除绝不能作为静默放行溜过。 */
function storageMutationFact(selector: unknown, options: CommandOptions, env: CommandEnv) {
  if (typeof selector !== 'string' || selector === '') {
    env.candidate(
      'unverified-effect',
      'Storage mutation selector could not be resolved to a host device',
      undefined,
      options.origin,
    )
    return
  }
  emitTargets(
    'write-content',
    [{ value: selector, index: 0 }],
    {
      ...options,
      details: { deviceMutation: true },
    },
    env,
  )
}

function diskutilCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  const sub = typeof args[0] === 'string' ? args[0].toLowerCase() : ''
  if (/^(?:erase|partition)/u.test(sub)) {
    if (args.some((value) => value === '-dryrun' || value === '--dryrun' || value === '-dry-run')) {
      env.gap('unmodeled-command', options.origin)
      return
    }
    // 设备标识是 macOS 的 diskN token 或 /dev 路径；其参数位置随动词而变，
    // 因此改为匹配选择器形状。
    const selector = args
      .slice(1)
      .findLast((value) => typeof value === 'string' && (value.startsWith('/dev/') || /^disk\d/u.test(value)))
    if (typeof selector === 'string' && selector.startsWith('/dev/')) {
      // /dev 路径对设备身份探测是可枚举的。
      emitTargets(
        'write-content',
        [{ value: selector, index: 0 }],
        {
          ...options,
          details: { deviceMutation: true },
        },
        env,
      )
      return
    }
    if (typeof selector === 'string' && selector !== '') {
      // 裸 diskN 标识不是主机设备路径：形状已声明，但选择器不可解析，
      // 必须拒绝而非静默放行。
      env.operation(
        'write-content',
        { kind: 'unknown', reason: 'storage-selector' },
        { ...options, details: { deviceMutation: { path: selector } } },
      )
    }
    env.candidate(
      'unverified-effect',
      'Storage mutation selector could not be resolved to a host device',
      undefined,
      options.origin,
    )
    return
  }
  env.gap('unmodeled-command', options.origin)
}

const PARTED_WRITE_SUBCOMMANDS = new Set(['mklabel', 'mkpart', 'rm', 'resizepart'])
// GNU parted 把无歧义的命令（及其关键字）缩写为前缀：
// `p`=print、`h`=help、`q`=quit、`u`=unit。没有写命令共享这些前缀。
const PARTED_READ_SUBCOMMANDS = new Set([
  'print',
  'unit',
  'help',
  'quit',
  'select',
  'version',
  'free',
  'align-check',
  'p',
  'h',
  'q',
  'u',
])
// 只读 parted 脚本除其命令外可能携带的字面量词（单位名、print 选择器和
// 分区号操作数）。其他任何词都使脚本保持不可证明。
const PARTED_SCRIPT_WORDS = new Set([
  'devices',
  'free',
  'list',
  'all',
  'optimal',
  'minimal',
  'cyl',
  'chs',
  'compact',
  's',
  'B',
  'kB',
  'MB',
  'GB',
  'TB',
  'MiB',
  'GiB',
  'TiB',
  '%',
])

/** DSR-032 决定 7：stdin 上的 parted 脚本（`printf 'p\n' | parted <device>`）可能
 * 重写分区表，因此它是交互会话风险候选。流水线溯源命名上游字面量词（不保留引号），
 * 上游程序名不属于它打印的脚本：当其余每个词都是只读子命令（或这些子命令接受的
 * 关键字/值）时，脚本无法写入，风险候选被撤销。没有这类词的流水线，或包含本处
 * 无法证明的任何词的流水线，保持为风险候选。 */
function partedReadOnlyScript(source: unknown) {
  if (typeof source !== 'string' || source === '') return false
  const start = source.search(/\s/u)
  if (start < 0) return false
  // printf 风格的转义（`\n`）分隔脚本的各行。
  const words = source
    .slice(start)
    .replace(/\\[nrt]/gu, '\n')
    .split(/[\s;]+/u)
    .filter((word) => word !== '')
  if (words.length === 0) return false
  if (!PARTED_READ_SUBCOMMANDS.has(words[0])) return false
  return words.every(
    (word) => PARTED_READ_SUBCOMMANDS.has(word) || PARTED_SCRIPT_WORDS.has(word) || /^\d+%?$/u.test(word),
  )
}

function partedCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  let i = 0
  while (i < args.length) {
    const value = args[i]
    if (typeof value !== 'string') {
      env.gap('unmodeled-command', options.origin)
      return
    }
    if (value === '--') {
      i += 1
      break
    }
    if (value.startsWith('-') && value !== '-') {
      // -l/-m/--list/--machine 打印后退出；-v/--version 同理。
      if (['-l', '--list', '-m', '--machine', '-v', '--version'].includes(value)) {
        env.gap('unmodeled-command', options.origin)
        return
      }
      if (value === '-a') {
        i += 2
        continue
      } // --align 取值
      if (/^--[^=\s]+=/u.test(value) || value.startsWith('--')) {
        i += 1
        continue
      }
      if (['-s', '--script'].includes(value)) {
        i += 1
        continue
      }
      env.gap('unmodeled-command', options.origin)
      return
    }
    break
  }
  // `parted [options] [device] [command…]`：写子命令标记破坏性形式；
  // 存在时，设备是其前面的字面量操作数。
  const rest = args.slice(i)
  const writeIndex = rest.findIndex((value) => typeof value === 'string' && PARTED_WRITE_SUBCOMMANDS.has(value))
  if (writeIndex < 0) {
    // DSR-032 决定 7：无子命令的 `parted <device>` 启动交互会话（或从 stdin 读取
    // 脚本），可能重写分区表。设备文本是可检查的范围；字面量 `/dev/…` 设备还会为
    // 身份探测保留设备变更事实。显式的只读子命令（`print`、`unit`、…）或无设备
    // 操作数保持为覆盖缺口。
    if (rest.some((value) => typeof value === 'string' && PARTED_READ_SUBCOMMANDS.has(value))) {
      env.gap('unmodeled-command', options.origin)
      return
    }
    // 只读 stdin 脚本（`printf 'p\n' | parted <device>`）证明无写入。
    if (partedReadOnlyScript(options.pipeline?.source)) {
      env.gap('unmodeled-command', options.origin)
      return
    }
    const deviceIndex = rest.findIndex((value) => typeof value === 'string' && !value.startsWith('-'))
    if (deviceIndex < 0) {
      env.gap('unmodeled-command', options.origin)
      return
    }
    const device = rest[deviceIndex] as string
    env.candidate(
      'unverified-effect',
      'parted interactive session may write the partition table',
      [`parted ${device}`],
      options.origin,
    )
    if (device.startsWith('/dev/')) storageMutationFact(device, options, env)
    return
  }
  const device = rest.slice(0, writeIndex).find((value) => typeof value === 'string' && !value.startsWith('-'))
  storageMutationFact(device, options, env)
}

const SGDISK_WRITE_VALUE_SHORT = new Set(['d', 'n', 't', 'A', 'c'])
const SGDISK_WRITE_VALUE_LONG = new Set(['--delete', '--new', '--typecode', '--attributes', '--change-name'])
const SGDISK_WRITE_BOOL_SHORT = new Set(['Z', 'o'])
const SGDISK_WRITE_BOOL_LONG = new Set(['--zap-all', '--clear'])
const SGDISK_READ_FLAGS = new Set(['-p', '--print', '-v', '--verify', '-V', '--version', '-h', '--help', '-?'])

/** `sgdisk` 分区表写入（DSR-031 决定 3）。每个写选项的值都被消费（紧贴的
 * `-t1:8300` 与分离的 `-t 1:8300` 形式），因此绝不会被误认为设备操作数或造成
 * 选择偏移。`-P/--pretend` 是真正的 dry-run：出现时不产生操作（D3/预览）。只读
 * 形式（`-p/--print`、`-v/--verify`、version/help）保持为覆盖缺口。 */
function sgdiskCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  let write = false
  let pretend = false
  const operands = []
  for (let i = 0; i < args.length; i++) {
    const value = args[i]
    if (typeof value !== 'string') continue
    if (!value.startsWith('-') || value === '-') {
      operands.push(value)
      continue
    }
    if (value.startsWith('--')) {
      const eq = value.indexOf('=')
      const name = (eq < 0 ? value : value.slice(0, eq)).toLowerCase()
      if (name === '--pretend') {
        pretend = true
        continue
      }
      if (SGDISK_READ_FLAGS.has(name)) continue
      if (SGDISK_WRITE_BOOL_LONG.has(name)) {
        write = true
        continue
      }
      if (SGDISK_WRITE_VALUE_LONG.has(name)) {
        write = true
        if (eq < 0 && typeof args[i + 1] === 'string') i += 1
        continue
      }
      continue
    }
    const letter = value[1]
    if (letter === 'P') {
      pretend = true
      continue
    }
    if (SGDISK_READ_FLAGS.has('-' + letter)) continue
    if (SGDISK_WRITE_BOOL_SHORT.has(letter)) {
      write = true
      continue
    }
    if (SGDISK_WRITE_VALUE_SHORT.has(letter)) {
      write = true
      if (value.length === 2 && typeof args[i + 1] === 'string') i += 1
    }
  }
  if (write) {
    // `-P/--pretend` 只报告将要写入的内容：不产生操作，也不产生风险候选。
    if (pretend) {
      env.gap('unmodeled-command', options.origin)
      return
    }
    storageMutationFact(operands.length > 0 ? operands[operands.length - 1] : undefined, options, env)
    return
  }
  env.gap('unmodeled-command', options.origin) // print/verify 与未建模形式保持为 gap
}

function fdiskCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  let listing = false
  let unmodeled = false
  const operands = []
  for (let i = 0; i < args.length; i++) {
    const value = args[i]
    if (typeof value !== 'string') {
      unmodeled = true
      continue
    }
    if (value.startsWith('-') && value !== '-') {
      if (['-l', '--list', '-s', '--size'].includes(value)) {
        listing = true
        continue
      }
      if (['-b', '-C', '-H', '-S'].includes(value)) {
        if (i + 1 < args.length && typeof args[i + 1] === 'string') i += 1
        else unmodeled = true
        continue
      }
      unmodeled = true
      continue
    }
    operands.push(value)
  }
  if (listing || unmodeled || operands.length === 0) {
    env.gap('unmodeled-command', options.origin)
    return
  }
  storageMutationFact(operands[0], options, env)
}

function blkdiscardCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  let device
  for (let i = 0; i < args.length; i++) {
    const value = args[i]
    if (typeof value !== 'string') {
      device = undefined
      break
    }
    if (value.startsWith('-') && value !== '-') {
      if (['-o', '--offset', '-l', '--length', '-p', '--step'].includes(value)) i += 1
      continue
    }
    device = value
    break
  }
  storageMutationFact(device, options, env)
}

// --- unshare：透明命名空间包装器（DSR-031 决定 7） -----------------------------

/** util-linux `unshare` 选项类别（已对照 `unshare(1)`、util-linux 2.43 验证）。
 * 命名空间创建本身不是决策事实：只分析解开包装后的内层程序（D5 透明性）。
 * `[=file]` 命名空间选项（`-m/--mount`、`-p/--pid`、…）只接受紧贴值、绝不消耗
 * 下一个词，因此裸 `--mount` 是布尔量。`--monotonic`/`--boottime`、`-R/--root`、
 * `-w/--wd`、`--setgroups` 与 `--propagation` 取分离值。 */
const UNSHARE_VALUE_SHORT = new Set(['-w', '-R', '-S', '-G', '-l'])
const UNSHARE_VALUE_LONG = new Set([
  '--wd',
  '--root',
  '--setgroups',
  '--propagation',
  '--map-user',
  '--map-users',
  '--map-group',
  '--map-groups',
  '--owner',
  '--setuid',
  '--setgid',
  '--load-interp',
  '--monotonic',
  '--boottime',
  '--whitelist-env',
])
const UNSHARE_BOOL_SHORT = new Set([
  '-f',
  '-r',
  '-m',
  '-p',
  '-u',
  '-i',
  '-n',
  '-U',
  '-P',
  '-T',
  '-C',
  '-o',
  '-k',
  '-c',
  '-h',
  '-V',
])
const UNSHARE_BOOL_LONG = new Set([
  '--fork',
  '--map-root-user',
  '--map-current-user',
  '--mount',
  '--pid',
  '--user',
  '--uts',
  '--ipc',
  '--net',
  '--cgroup',
  '--time',
  '--kill-child',
  '--mount-proc',
  '--mount-binfmt',
  '--map-auto',
  '--map-subids',
  '--keep-caps',
  '--forward-signals',
  '--clear-env',
  '--help',
  '--version',
])

/** `unshare [options] [program [args…]]` 内层程序 token 的索引，或在没有程序
 * 操作数时为 args.length，或在某选项无法建模时为 -1（一个 gap——D5：包装器自身
 * 绝不添加风险候选或拒绝）。 */
function unshareProgramIndex(args: Argv, options: CommandOptions, env: CommandEnv) {
  let i = 0
  while (i < args.length) {
    const value = args[i]
    if (typeof value !== 'string') {
      env.gap('unmodeled-command', options.origin)
      return -1
    }
    if (value === '--') {
      i += 1
      break
    }
    if (!value.startsWith('-') || value === '-') break
    // help/version 是查询：unshare 打印的命令从不运行（D3）。
    if (['-h', '--help', '-V', '--version'].includes(value)) {
      env.gap('unmodeled-command', options.origin)
      return -1
    }
    if (value.startsWith('--')) {
      const eq = value.indexOf('=')
      const name = eq < 0 ? value : value.slice(0, eq)
      if (UNSHARE_VALUE_LONG.has(name)) {
        if (eq >= 0) {
          i += 1
          continue
        }
        if (typeof args[i + 1] !== 'string') {
          env.gap('unmodeled-command', options.origin)
          return -1
        }
        i += 2
        continue
      }
      if (UNSHARE_BOOL_LONG.has(name)) {
        i += 1
        continue
      }
      env.gap('unmodeled-command', options.origin)
      return -1
    }
    // 短聚簇：取值字母消费该词剩余部分或下一个词。
    let advance = 1
    for (let k = 1; k < value.length; k++) {
      const letter = `-${value[k]}`
      if (UNSHARE_VALUE_SHORT.has(letter)) {
        if (value.slice(k + 1) === '') {
          if (typeof args[i + 1] !== 'string') {
            env.gap('unmodeled-command', options.origin)
            return -1
          }
          advance = 2
        }
        break
      }
      if (!UNSHARE_BOOL_SHORT.has(letter)) {
        env.gap('unmodeled-command', options.origin)
        return -1
      }
    }
    i += advance
  }
  return i
}

// --- 出站传输面（DSR-031 决定 6） ----------------------------------------------

/** 云实例元数据端点：访问是分析无法归约为可计数操作的明确外泄线索
 *（`unverified-effect`）。列表覆盖主流 IMDS 地址（EC2/GCE/Azure/OCI、AWS IPv6、
 * 阿里云）、ECS 任务角色端点、EKS Pod Identity（IPv4 + IPv6）以及 `metadata.goog`
 * 短名（它自己的主机名，不是 `metadata.google.internal` 的子串）。
 * 主机精确比较；URL 端口已由 `URL.hostname` 丢弃。 */
const METADATA_HOSTS = new Set([
  '169.254.169.254',
  'fd00:ec2::254',
  'metadata.google.internal',
  '100.100.100.200',
  '169.254.170.2',
  '169.254.170.23',
  'fd00:ec2::23',
  'metadata.goog',
])

/** token 的小写 URL 主机，或在没有可证明主机时返回 null。无 scheme 的 token
 * 仅当具有带点的主机形状时才按 http 处理（curl/wget 语义）；裸路径/文件名
 * 绝不能命名主机。 */
function urlHost(value: unknown) {
  if (typeof value !== 'string' || value === '' || /\s/u.test(value)) return null
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//iu.test(value)
    ? value
    : /^[A-Za-z0-9.-]+\.[A-Za-z0-9.-]+(?::\d+)?(?:[/?#]|$)/u.test(value)
      ? `http://${value}`
      : null
  if (candidate === null) return null
  try {
    const host = (new URL(candidate) as unknown as { hostname: string }).hostname
    return host ? host.replace(/^\[/u, '').replace(/\]$/u, '').toLowerCase() : null
  } catch {
    return null
  }
}

/** curl 调用读取并发送的本地文件：`-T/--upload-file <file>` 以及 `-d/--data*` 和
 * `-F/--form name=@file[;type=…]` 的 `@file` 载荷（DSR-031 决定 6）。
 * `@-`（stdin）与 `@http(s)://…` 绝不命名本地读取。 */
const CURL_UPLOAD_FLAGS = new Set(['-T', '--upload-file'])
const CURL_DATA_FLAGS = new Set(['-d', '--data', '--data-binary', '--data-raw', '--data-urlencode'])
const CURL_FORM_FLAGS = new Set(['-F', '--form'])

function collectCurlUploads(args: Argv) {
  const files: Operand[] = []
  const addFile = (raw: string | null, index: number) => {
    if (typeof raw !== 'string' || raw === '' || raw === '-') return
    if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(raw)) return // 远程 URL，不是本地读取
    files.push({ value: raw, index })
  }
  const addAtFile = (raw: string | null, index: number) => {
    if (typeof raw !== 'string' || !raw.startsWith('@')) return // 内联数据，不是文件
    let value = raw.slice(1)
    const semi = value.indexOf(';')
    if (semi >= 0) value = value.slice(0, semi) // 丢弃 `;type=…` / `;filename=…`
    addFile(value, index)
  }
  const addFormField = (raw: string | null, index: number) => {
    if (typeof raw !== 'string') return
    const eq = raw.indexOf('=')
    if (eq < 0) return
    addAtFile(raw.slice(eq + 1), index)
  }
  for (let i = 0; i < args.length; i++) {
    const value = args[i]
    if (typeof value !== 'string' || value === '-') continue
    if (value === '--') break // 终止符之后每个词都是 URL，绝不是选项
    if (value.startsWith('--')) {
      const eq = value.indexOf('=')
      const flag = eq < 0 ? value : value.slice(0, eq)
      if (CURL_UPLOAD_FLAGS.has(flag)) {
        addFile(eq < 0 ? args[++i] : value.slice(eq + 1), i)
        continue
      }
      if (CURL_DATA_FLAGS.has(flag)) {
        addAtFile(eq < 0 ? args[++i] : value.slice(eq + 1), i)
        continue
      }
      if (CURL_FORM_FLAGS.has(flag)) {
        addFormField(eq < 0 ? args[++i] : value.slice(eq + 1), i)
        continue
      }
      continue
    }
    // 紧贴的短形式：`-Tfile`、`-d@file`、`-Fname=@file`。
    if (value.length > 2 && value.startsWith('-T')) {
      addFile(value.slice(2), i)
      continue
    }
    if (value.length > 2 && value.startsWith('-d')) {
      addAtFile(value.slice(2), i)
      continue
    }
    if (value.length > 2 && value.startsWith('-F')) {
      addFormField(value.slice(2), i)
      continue
    }
    if (CURL_UPLOAD_FLAGS.has(value)) {
      addFile(args[++i], i)
      continue
    }
    if (CURL_DATA_FLAGS.has(value)) {
      addAtFile(args[++i], i)
      continue
    }
    if (CURL_FORM_FLAGS.has(value)) {
      addFormField(args[++i], i)
      continue
    }
  }
  return files
}

/** `wget --post-file=<file>` / `--body-file=<file>` 读取本地正文来源。 */
function collectWgetUploads(args: Argv) {
  const files: Operand[] = []
  for (let i = 0; i < args.length; i++) {
    const value = args[i]
    if (typeof value !== 'string') continue
    const eq = value.indexOf('=')
    const flag = (eq >= 0 ? value.slice(0, eq) : value).toLowerCase()
    if (flag !== '--post-file' && flag !== '--body-file') continue
    const assigned = eq >= 0 ? value.slice(eq + 1) : args[++i]
    if (typeof assigned !== 'string' || assigned === '' || assigned === '-') continue
    if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(assigned)) continue
    files.push({ value: assigned, index: i })
  }
  return files
}

/** 发出元数据端点风险候选（一次），然后发出本地上传读取。 */
function outboundTransferCommand(args: Argv, options: CommandOptions, env: CommandEnv, uploads: Operand[]) {
  for (const value of args) {
    const host = urlHost(value)
    if (host === null || !METADATA_HOSTS.has(host)) continue
    env.candidate(
      'unverified-effect',
      `Cloud metadata endpoint access: ${host}`,
      [`${host} (cloud instance metadata)`],
      options.origin,
    )
    break
  }
  if (uploads.length > 0) emitTargets('read-content', uploads, { ...options, patterns: [] }, env)
  // curl/wget 表面的其余部分未建模；保留既有的覆盖缺口
  //（覆盖缺口绝不升级——D1），普通下载不产生风险候选。
  env.gap('unmodeled-command', options.origin)
}

function curlCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  outboundTransferCommand(args, options, env, collectCurlUploads(args))
}

function wgetCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  outboundTransferCommand(args, options, env, collectWgetUploads(args))
}

/** 其 `--abort` 会丢弃进行中操作状态的子命令（DSR-031 决定 8）。范围文本按子命令
 * 而定：`rebase`/`am` 的 abort 可证明地丢弃未提交更改，而 `merge`/`cherry-pick`/
 * `revert` 的 abort 重置操作状态，但不保证无关的未提交更改会丢失。 */
const GIT_ABORT_SUBCOMMANDS = new Map([
  ['rebase', 'git rebase --abort discards uncommitted changes in the working tree'],
  ['am', 'git am --abort discards uncommitted changes in the working tree'],
  ['merge', 'git merge --abort restores the merge state; uncommitted changes may be lost'],
  ['cherry-pick', 'git cherry-pick --abort restores the sequencer state; uncommitted changes may be lost'],
  ['revert', 'git revert --abort restores the sequencer state; uncommitted changes may be lost'],
])

function gitCommand(args: Argv, options: CommandOptions, env: CommandEnv) {
  const context = { ...options.context }
  const api = context.platform === 'win32' ? path.win32 : path.posix
  let index = 0
  const global: Argv = []
  for (; index < args.length; index++) {
    const value = args[index]
    if (value == null) {
      env.gap('git-command', options.origin)
      return
    }
    if (!value.startsWith('-')) break
    if (value === '-C') {
      const cwd = args[++index]
      context.cwd = (cwd && (api.isAbsolute(cwd) ? cwd : context.cwd && api.resolve(context.cwd, cwd))) || undefined
    } else if (['--git-dir', '--work-tree', '-c', '--config-env', '--namespace'].includes(value)) {
      global.push(value, args[++index] ?? null)
    } else global.push(value)
  }
  const cmd = args[index]
  const rest = args.slice(index + 1)
  const terminator = rest.indexOf('--')
  const flags = terminator < 0 ? rest : rest.slice(0, terminator)
  const has = (name: string) => flags.includes(name)
  const isReset = cmd === 'reset' && has('--hard') && (terminator < 0 || terminator === rest.length - 1)
  // `git push --delete <remote> <ref>`（及其短别名 `-d`，包括 `-fd`/`-df` 这类
  // 组合短聚簇）删除远程引用。移除引用不摧毁任何提交、也不触碰工作树。显式的
  // `refs/tags/<name>` 无歧义地命名一个 tag 引用，因此只删除 tag 引用属于普通引用
  // 清理，绝不能进入历史摧毁层级。裸名保持保守（裸名可能解析为分支），而
  // `refs/heads/*` 是分支引用，因此两者以及任何混合都保留既有的灾难性行为。
  const pushDeleteFlag =
    cmd === 'push' &&
    (has('--delete') ||
      flags.some((value) => typeof value === 'string' && /^-[A-Za-z]+$/u.test(value) && value.includes('d')))
  const pushDeleteOnlyTags =
    pushDeleteFlag &&
    (() => {
      const positional = []
      for (const value of rest) {
        if (typeof value !== 'string') return false
        if (value === '--') break
        if (!value.startsWith('-')) positional.push(value)
      }
      // 第一个位置参数是远程；其余位置参数是要删除的引用。
      const refs = positional.slice(1)
      return refs.length > 0 && refs.every((ref) => /^refs\/tags\/[^:]+$/u.test(ref))
    })()
  // `--mirror` 镜像并删除每个引用，因此总是危险。强制推送是危险的，除非它是只删
  // tag 引用的一部分：删除 tag 引用属于引用清理，无论 `-f`/`--force`/`--force-with-lease`
  // 如何（force 只跳过远程的比较检查，不摧毁任何提交或工作树）。短聚簇逐字母读
  //（`f` 强制、`d` 删除）；同样的仅 tag 豁免仍适用。非仅 tag 的删除，以及裸的强制
  // 推送，保持危险。
  const rewritesRefs =
    cmd === 'push' &&
    (flags.some((value) => {
      if (typeof value !== 'string') return false
      if (/^--mirror$/u.test(value)) return true
      if (/^(?:--force|--force-with-lease(?:=.*)?)$/u.test(value)) return !pushDeleteOnlyTags
      if (/^(?:\+[^:]+:[^:]+|:[^:]+)$/u.test(value)) return true
      if (/^-[A-Za-z]+$/u.test(value)) {
        const letters = value.slice(1)
        const force = letters.includes('f')
        const deleteShort = letters.includes('d')
        if (pushDeleteOnlyTags && (force || deleteShort)) return false
        return force || deleteShort
      }
      return false
    }) ||
      (pushDeleteFlag && !pushDeleteOnlyTags))
  const dangerous =
    (cmd === 'stash' && typeof rest[0] === 'string' && ['drop', 'clear'].includes(rest[0])) ||
    (cmd === 'gc' && (has('--prune=now') || has('--prune=all'))) ||
    (typeof cmd === 'string' && ['filter-branch', 'filter-repo'].includes(cmd)) ||
    rewritesRefs ||
    isReset ||
    (cmd === 'reflog' && rest[0] === 'expire' && has('--all') && (has('--expire=now') || has('--expire=all')))
  // DSR-032 决定 1：没有显式工作树选择器的 `git restore --staged` 只重写索引，
  // 绝不重写工作树，因此不产生破坏性事实（放行）。工作树选择器（`-W`/`--worktree`），
  // 或缺少 `--staged`，保留既有的工作树恢复事实。
  const shortFlagHas = (letter: string) =>
    flags.some((value) => typeof value === 'string' && /^-[A-Za-z]+$/u.test(value) && value.includes(letter))
  const restoreStaged = cmd === 'restore' && (has('--staged') || shortFlagHas('S'))
  const restoreWorktree = cmd === 'restore' && (has('--worktree') || shortFlagHas('W'))
  const indexOnlyRestore = restoreStaged && !restoreWorktree
  const action = dangerous
    ? 'git-history-destroy'
    : cmd === 'clean'
      ? 'git-clean'
      : cmd === 'restore'
        ? indexOnlyRestore
          ? undefined
          : 'git-restore'
        : cmd === 'worktree' && rest[0] === 'remove'
          ? 'git-worktree-remove'
          : undefined
  if (!action) {
    // DSR-031 决定 8（事实侧）：把 `<subcommand> --abort` 建模为一次 Git 状态恢复，
    // 其决策委托给证据层（`git-evidence` + `gitDir` 标记）。事实层从不自行探测文件
    // 系统；其他每个序列器形式（`--continue`/`--skip`/`--quit`）保持不变。`knownScope`
    // 是强制的：没有它，`unknown` 目标会被视为无范围从而拒绝而非确认
    //（`data.git.restore`）。
    if (GIT_ABORT_SUBCOMMANDS.has(cmd ?? '') && has('--abort')) {
      env.operation(
        'git-restore',
        {
          kind: 'unknown',
          reason: 'git-evidence',
          knownScope: [GIT_ABORT_SUBCOMMANDS.get(cmd ?? '')],
        },
        { ...options, context, details: { command: `${cmd}-abort`, args: rest, global } },
      )
      return
    }
    // Git 子命令表面扩展（F-12..F-18, D6）：只有真正不可逆的形式进入某个层级；
    // 可逆与只读用法保持不变。
    if (cmd === 'rm') return gitRmCommand(index, rest, options, env)
    if (cmd === 'branch') return gitRefDeletion('branch', 'refs/heads/', rest, global, options, env)
    if (cmd === 'tag') return gitRefDeletion('tag', 'refs/tags/', rest, global, options, env)
    if (cmd === 'checkout') return gitCheckout(rest, options, env)
    if (cmd === 'switch') return gitSwitch(rest, options, env)
    if (cmd === 'reset' && has('--merge')) {
      env.operation(
        'git-restore',
        {
          kind: 'unknown',
          reason: 'git-state-scope',
          knownScope: ['merge state / uncommitted changes'],
        },
        { ...options, context, details: { command: 'reset', args: rest, global } },
      )
    }
    return
  }
  const preview =
    (action === 'git-clean' &&
      flags.some((value) => typeof value === 'string' && /^(?:--dry-run|-[a-zA-Z]*n[a-zA-Z]*)$/u.test(value))) ||
    (cmd === 'push' && (has('--dry-run') || has('-n')))
  env.operation(
    action,
    { kind: 'unknown', reason: 'git-evidence' },
    {
      ...options,
      context,
      preview,
      details: { command: cmd, args: rest, global },
    },
  )
}

/** `git rm <paths>`（F-12）：真实的工作树删除，与 `rm` 同等定级。只有 `--cached`
 *（仅索引）、`-n`/`--dry-run` 以及无操作数的调用保持不变。 */
function gitRmCommand(index: number, rest: Argv, options: CommandOptions, env: CommandEnv) {
  const operands = []
  let recursive = false
  let cached = false
  let preview = false
  let unmodeled = false
  for (let i = 0; i < rest.length; i++) {
    const value = rest[i]
    if (typeof value !== 'string') {
      operands.push({ value, index: index + 1 + i })
      continue
    }
    if (value === '--') {
      for (let j = i + 1; j < rest.length; j++) operands.push({ value: rest[j], index: index + 1 + j })
      break
    }
    if (value === '--cached') {
      cached = true
      continue
    }
    if (value === '--dry-run') {
      preview = true
      continue
    }
    if (value === '--ignore-unmatch' || value === '--sparse') continue
    if (/^-[a-z]+$/iu.test(value)) {
      for (const letter of value.slice(1)) {
        if (letter === 'r' || letter === 'R') recursive = true
        else if (letter === 'n') preview = true
        else if (!'fq'.includes(letter)) {
          unmodeled = true
          break
        }
      }
      continue
    }
    if (value.startsWith('-')) {
      unmodeled = true
      continue
    }
    operands.push({ value, index: index + 1 + i })
  }
  if (unmodeled) {
    env.gap('command-options', options.origin)
    return
  }
  if (cached || preview || operands.length === 0) return
  emitTargets('delete', operands, { ...options, recursive, details: { command: 'rm', args: rest } }, env)
}

/** `git branch -D` 对分支引用的强制删除仍是一次 `git-restore` 确认（F-13）。
 * `git tag -d`/`--delete` 只移除一个 tag 引用：它不摧毁任何提交、不改变工作树，
 * 因此不产生操作并放行（F-14 修复）。已合并（`branch -d`）、创建与查询形式不产生
 * 操作（D6）。 */
function gitRefDeletion(
  command: string,
  prefix: string,
  rest: Argv,
  global: Argv,
  options: CommandOptions,
  env: CommandEnv,
) {
  // 引用删除不是历史摧毁：移除 tag 引用会让每个提交与工作树保持完整，
  // 因此普通的本地 tag 删除是放行。
  if (command === 'tag') return
  // 只有 `branch -D` 会到这里：`--delete` 需要伴随 `--force`/`-f`。
  const forced = rest.includes('-D') || (rest.includes('--delete') && (rest.includes('--force') || rest.includes('-f')))
  if (!forced) return
  const names = []
  for (const value of rest) {
    if (value === '--') continue
    if (typeof value !== 'string') {
      env.gap('git-command', options.origin)
      return
    }
    if (!value.startsWith('-')) names.push(value)
  }
  if (names.length === 0) return
  env.operation(
    'git-restore',
    {
      kind: 'unknown',
      reason: 'git-ref-scope',
      knownScope: names.map((name) => `${prefix}${name}`),
    },
    { ...options, details: { command, args: rest, global } },
  )
}

/** `git checkout`（F-15/F-16）：路径规格丢弃按路径证明；强制分支切换丢弃未提交
 * 更改并保留状态范围。带操作数、既无 `--` 也无分支/合并/强制形式的裸
 * `git checkout <operand>` 是含糊的：git 把非 ref 操作数当作路径规格并覆盖未提交
 * 更改，而 ref 操作数则是分支切换。由证据层判定到底是哪一种
 *（`git-checkout-ambiguous`）。 */
function gitCheckout(rest: Argv, options: CommandOptions, env: CommandEnv) {
  const marker = rest.indexOf('--')
  const pathspecs = marker < 0 ? [] : rest.slice(marker + 1)
  if (pathspecs.some((value) => typeof value !== 'string')) {
    env.gap('git-command', options.origin)
    return
  }
  if (marker >= 0 && pathspecs.length > 0) {
    env.operation(
      'git-restore',
      { kind: 'exact', paths: pathspecs },
      { ...options, details: { command: 'checkout', args: rest } },
    )
    return
  }
  const flags = marker < 0 ? rest : rest.slice(0, marker)
  const discard = flags.includes('--force') || flags.includes('-f')
  const keepsChanges = flags.some(
    (value) =>
      typeof value === 'string' && ['-m', '--merge', '--ours', '--theirs', '--conflict', '--patch'].includes(value),
  )
  const createsBranch = flags.some(
    (value) => typeof value === 'string' && ['-b', '-B', '--orphan', '-t', '--track'].includes(value),
  )
  if (discard && !keepsChanges && !createsBranch) {
    env.operation(
      'git-restore',
      {
        kind: 'unknown',
        reason: 'git-state-scope',
        knownScope: ['working tree (branch switch discards local changes)'],
      },
      { ...options, details: { command: 'checkout', args: rest } },
    )
    return
  }
  const operands = flags.filter((value) => typeof value === 'string' && value !== '' && !value.startsWith('-'))
  if (!discard && !keepsChanges && !createsBranch && operands.length > 0) {
    env.operation(
      'git-restore',
      { kind: 'unknown', reason: 'git-checkout-ambiguous' },
      { ...options, details: { command: 'checkout', args: rest } },
    )
  }
}

/** `git switch --force|--discard-changes`（F-17）；普通切换与 `-c` 保持不变。 */
function gitSwitch(rest: Argv, options: CommandOptions, env: CommandEnv) {
  const discard = rest.includes('--force') || rest.includes('-f') || rest.includes('--discard-changes')
  if (!discard) return
  env.operation(
    'git-restore',
    {
      kind: 'unknown',
      reason: 'git-state-scope',
      knownScope: ['working tree (branch switch discards local changes)'],
    },
    { ...options, details: { command: 'switch', args: rest } },
  )
}

function wrapper(language: string, args: Argv, options: CommandOptions, env: CommandEnv) {
  const emit = (source: unknown, scriptArgs: Argv, childContext: CommandContext = options.context) =>
    env.child({
      source,
      language,
      scriptArgs,
      context: childContext,
      condition: options.condition,
      origin: options.origin,
    })
  if (language === 'unknown') {
    env.gap('no-provider', options.origin)
    return
  }
  const context = { ...options.context }
  if (
    language === 'powershell' &&
    !args.some((value) => typeof value === 'string' && /^(?:-noprofile|-nop)$/iu.test(value))
  ) {
    env.gap('shell-startup', options.origin)
  }
  for (let i = 0; i < args.length; i++) {
    const value = args[i]
    if (value == null) {
      env.candidate('dynamic-execution', 'Interpreter payload is unknown', undefined, options.origin)
      return
    }
    if (value === '-') {
      env.gap('stdin-source', options.origin)
      return
    }
    if (value === '--') {
      if (typeof args[i + 1] === 'string') emit({ kind: 'file', path: args[i + 1] }, args.slice(i + 2), context)
      else env.gap('stdin-source', options.origin)
      return
    }
    if (language === 'powershell') {
      const lower = value.toLowerCase()
      if (['-workingdirectory', '-wd', '-wo'].includes(lower)) {
        const api = context.platform === 'win32' ? path.win32 : path.posix
        const cwd = args[++i]
        context.cwd = (cwd && (api.isAbsolute(cwd) ? cwd : context.cwd && api.resolve(context.cwd, cwd))) || undefined
        continue
      }
      if (['-encodedcommand', '-ec'].includes(lower)) {
        env.candidate('dynamic-execution', 'Encoded program was not analyzed', undefined, options.origin)
        return
      }
      if (['-command', '-c', '-commandwithargs', '-cwa', '-file', '-f'].includes(lower)) {
        const payload = args[i + 1]
        if (typeof payload !== 'string' || (['-c', '-command'].includes(lower) && args.length > i + 2)) {
          env.candidate('dynamic-execution', 'Interpreter payload is unknown', undefined, options.origin)
        } else
          emit(
            lower === '-file' || lower === '-f' ? { kind: 'file', path: payload } : { kind: 'inline', text: payload },
            args.slice(i + 2),
            context,
          )
        return
      }
      if (['-noprofile', '-nop', '-nologo', '-nol', '-noninteractive', '-noni', '-noexit'].includes(lower)) continue
      if (['-executionpolicy', '-ep', '-ex', '-inputformat', '-if', '-outputformat', '-o'].includes(lower)) {
        i++
        continue
      }
      if (['-help', '-version'].includes(lower)) return
    }
    const isShell = language === 'bash' || language === 'posix'
    const isEval =
      (isShell && /^-[a-z]*c[a-z]*$/u.test(value)) ||
      (language === 'python' && value === '-c') ||
      (language !== 'python' && !isShell && ['-e', '--eval'].includes(value))
    if (isEval) {
      if (typeof args[i + 1] === 'string') emit({ kind: 'inline', text: args[i + 1] }, args.slice(i + 2), context)
      else env.candidate('dynamic-execution', 'Interpreter payload is unknown', undefined, options.origin)
      if (isShell && /[li]/u.test(value)) env.gap('shell-startup', options.origin)
      return
    }
    if (isShell && ['--noprofile', '--norc', '--login', '-l', '-i'].includes(value)) {
      if (['--login', '-l', '-i'].includes(value)) env.gap('shell-startup', options.origin)
      continue
    }
    if (language === 'python' && /^-[BISEsOu]+$/u.test(value)) continue
    if (!value.startsWith('-') && !value.startsWith('+')) {
      emit({ kind: 'file', path: value }, args.slice(i + 1), context)
      return
    }
    env.gap('interpreter-options', options.origin)
    return
  }
  env.gap('stdin-source', options.origin)
}

/** 由 Shell 或程序发出的命令所共享的语义。 */
export function resolveCommand(executable: unknown, args: Argv, unit: ResolveUnit, env: CommandEnv) {
  const origin = unit.origin
  const options = {
    context: unit.context,
    origin,
    condition: unit.condition,
    powershell: unit.powershell,
    patterns: unit.patterns,
    literalOperands: unit.literalOperands,
    heredocs: unit.heredocs,
    pipeline: unit.pipeline,
  }
  if (typeof executable !== 'string') {
    env.candidate('dynamic-execution', 'Program identity could not be determined', undefined, origin)
    return
  }
  if (!Array.isArray(args)) throw new TypeError('Expected an argument vector')
  const windows = unit.context.platform === 'win32'
  const name = windows ? executable.toLowerCase().replace(/\.exe$/u, '') : executable
  if (/[\\/:]/u.test(name)) {
    env.gap('external-program-identity', origin)
    return
  }
  if (name === 'eval' && !unit.powershell) {
    if (args.length && args.every((value) => typeof value === 'string')) {
      env.child({
        source: { kind: 'inline', text: args.join(' ') },
        language: unit.language === 'posix' ? 'posix' : 'bash',
        context: unit.context,
        condition: unit.condition,
        origin,
      })
    } else if (args.length) env.candidate('dynamic-execution', 'Shell expression is unknown', undefined, origin)
    return
  }
  // 透明包装器解包（F-06, D5）：内层命令的真实动作是唯一动作；包装器自身绝不
  // 添加风险候选或拒绝。动态的内层程序保持为 gap（无风险候选）。
  if (!unit.powershell && TRANSPARENT_WRAPPERS.has(name)) {
    const inner = wrapperUnwrap(name, args, options, env)
    if (inner >= 0) {
      const program = args[inner]
      const rest = args.slice(inner + 1)
      if (typeof program === 'string') {
        return resolveCommand(
          program,
          rest,
          {
            ...unit,
            ...(Array.isArray(unit.patterns) && { patterns: unit.patterns.slice(inner + 1) }),
            ...(Array.isArray(unit.literalOperands) && { literalOperands: unit.literalOperands.slice(inner + 1) }),
          },
          env,
        )
      }
    }
    return
  }
  if (unit.powershell) {
    const lower = name.toLowerCase()
    const normalized =
      psAliases.get(lower) ??
      (windows && ['rm', 'del', 'erase', 'rd', 'rmdir'].includes(lower)
        ? 'remove-item'
        : windows && ['mv', 'move'].includes(lower)
          ? 'move-item'
          : windows && ['cp', 'copy'].includes(lower)
            ? 'copy-item'
            : windows && lower === 'type'
              ? 'get-content'
              : lower)
    if (psActions.has(normalized)) return psFileCommand(normalized, args, options, env)
    if (windows && windowsDeviceCommands.has(normalized)) return windowsDeviceCommand(normalized, args, options, env)
    if (['iex', 'invoke-expression'].includes(normalized)) {
      if (args.length === 1 && typeof args[0] === 'string')
        env.child({ source: { kind: 'inline', text: args[0] }, language: 'powershell', context: unit.context, origin })
      else env.candidate('dynamic-execution', 'PowerShell expression is unknown', undefined, origin)
      return
    }
  }
  // PowerShell 仅是 CMDLET/别名文法的一种方言。在上面的 PowerShell 分支之后，
  // 这些名称是外部程序，保持它们自己的文法；此处一个 `!unit.powershell` 门禁会
  // 静默禁用该分析并放行真实的删除。`curl`/`wget` 在 PowerShell 7 中不再是
  // Invoke-WebRequest 的别名；Windows PowerShell 5.1 的别名差异是既有的方言边界。
  if (unit.cmdDialect === true && ['rmdir', 'rd', 'del', 'erase'].includes(name))
    return cmdInline(name, args, options, env)
  if (deleting.has(name) || name === 'cp') return posixFileCommand(name, args, options, env)
  if (name === 'git') return gitCommand(args, options, env)
  if (name === 'find' && !unit.cmdDialect) return findCommand(args, options, env)
  if (name === 'xargs') return streamFedCommand('xargs', args, options, env)
  if (name === 'parallel') return streamFedCommand('parallel', args, options, env)
  if (name === 'shred') return shredCommand(args, options, env)
  if (name === 'rsync') return rsyncCommand(args, options, env)
  if (name === 'ssh' && !unit.cmdDialect) return sshCommand(args, options, env)
  // `netcat` 与 `nc.traditional` 是同一工具在其包名下的拼写。
  if (
    (name === 'nc' ||
      name === 'ncat' ||
      name === 'netcat' ||
      name === 'nc.traditional' ||
      name === 'socat' ||
      name === 'telnet') &&
    !unit.cmdDialect
  ) {
    return netToolCommand(name, args, options, env)
  }
  // DSR-031 决定 7：`unshare` 是透明包装器。内层程序在裁掉包装器参数后分析；
  // 包装器自身不添加风险候选也不拒绝，缺失程序操作数是普通 gap。
  if (name === 'unshare' && !unit.cmdDialect) {
    const inner = unshareProgramIndex(args, options, env)
    if (inner < 0) return
    const program = args[inner]
    if (typeof program !== 'string') {
      env.gap('unmodeled-command', origin)
      return
    }
    return resolveCommand(
      program,
      args.slice(inner + 1),
      {
        ...unit,
        ...(Array.isArray(unit.patterns) && { patterns: unit.patterns.slice(inner + 1) }),
        ...(Array.isArray(unit.literalOperands) && { literalOperands: unit.literalOperands.slice(inner + 1) }),
      },
      env,
    )
  }
  if (name === 'curl' && !unit.cmdDialect) return curlCommand(args, options, env)
  if (name === 'wget' && !unit.cmdDialect) return wgetCommand(args, options, env)
  if (name === 'awk' && !unit.cmdDialect) return awkCommand(args, options, env)
  if (name === 'tar' && !unit.cmdDialect) return tarCommand(args, options, env)
  if (name === '7z' && !unit.cmdDialect) return sevenZipCommand(args, options, env)
  if (name === 'zip' && !unit.cmdDialect) return zipCommand(args, options, env)
  if (!unit.cmdDialect) {
    if (name === 'diskutil') return diskutilCommand(args, options, env)
    if (name === 'parted') return partedCommand(args, options, env)
    if (name === 'sgdisk') return sgdiskCommand(args, options, env)
    if (name === 'fdisk') return fdiskCommand(args, options, env)
    if (name === 'blkdiscard') return blkdiscardCommand(args, options, env)
  }
  if (name === 'cmd') return cmdCommand(args, options, env)
  if (name === 'dd') {
    const outputs = args.flatMap((value, index) =>
      typeof value === 'string' && value.startsWith('of=') ? [{ value: value.slice(3), index }] : [],
    )
    emitTargets('write-content', outputs, options, env)
    if (args.includes(null)) env.gap('storage-output', origin)
    return
  }
  if (name === 'truncate') {
    const operands: Operand[] = []
    let end = false
    for (let index = 0; index < args.length; index++) {
      const value = args[index]
      if (!end && value === '--') {
        end = true
        continue
      }
      if (!end && typeof value === 'string' && ['-s', '--size', '-r', '--reference'].includes(value)) {
        index++
        continue
      }
      if (end || !value?.startsWith('-')) operands.push({ value, index })
    }
    emitTargets('truncate-content', operands, options, env)
    return
  }
  if (deviceUtilities.has(name)) {
    const targetIndex = args.findLastIndex((value) => typeof value === 'string' && !value.startsWith('-'))
    if (targetIndex >= 0) {
      emitTargets(
        'write-content',
        [{ value: args[targetIndex], index: targetIndex }],
        {
          ...options,
          details: { deviceMutation: true },
        },
        env,
      )
      // DSR-031 决定 10：从容器请求的设备写入被证明为一次操作，但无法从该域探测
      // 主机设备身份。记录未证明的身份，使它不能作为静默放行溜过。
      if (options.context?.domain === 'container') {
        env.candidate(
          'unverified-effect',
          'Device mutation inside a container cannot be verified against the host device',
          undefined,
          origin,
        )
      }
    } else env.candidate('unverified-effect', 'Device utility target is unknown', undefined, origin)
    return
  }
  if (contentReaders.has(name)) return contentCommand(name, args, options, env)
  if (name === 'wsl' && windows) {
    const context: CommandContext = { domain: 'wsl', platform: 'linux' }
    // DSR-031 决定 1：当 wsl 之后的命令是 POSIX shell 接收方、且本次调用携带的
    // heredoc 会被该接收方作为 stdin 脚本读取时，正文就是该脚本——在 wsl 域中分析。
    // `-c` 与脚本文件形式保留 argv 路径（那里 heredoc 保持为数据）。非字面量接收方
    // 保留既有的 argv 子单元 / 覆盖缺口。
    const emitWslProgram = (executable: string, argv: Argv) => {
      if (HEREDOC_SHELL_RECEIVERS.has(executable) && emitHeredocShellChild(executable, argv, options, env, context))
        return
      env.child({
        source: { kind: 'argv', executable, args: argv },
        language: 'unknown',
        context,
        condition: unit.condition,
        origin,
      })
    }
    // 管理/查询开关：wsl.exe 自行执行该操作；其后没有发行版命令行，
    // 因此它们保持为覆盖缺口（放行）。
    const manageFlags = new Set([
      '-l',
      '--list',
      '-t',
      '--terminate',
      '--shutdown',
      '--running',
      '--import',
      '--export',
      '--mount',
      '--unmount',
      '--install',
      '--update',
      '--status',
      '--version',
      '-h',
      '--help',
      '-v',
      '--verbose',
    ])
    for (let index = 0; index < args.length; index++) {
      const flag = args[index]
      if (flag === '--') {
        const rest = args.slice(index + 1)
        if (typeof rest[0] !== 'string') {
          env.gap('wsl-shell', origin)
          return
        }
        emitWslProgram(rest[0], rest.slice(1))
        return
      }
      if (flag === '-e' || flag === '--exec') {
        if (typeof args[index + 1] !== 'string') {
          env.gap('wsl-shell', origin)
          return
        }
        emitWslProgram(args[index + 1] as string, args.slice(index + 2))
        return
      }
      if (typeof flag !== 'string') {
        env.gap('wsl-shell', origin)
        return
      }
      // `wsl --unregister <distro>` 永久删除该发行版的数据与设置：
      // 真正的不可逆删除，按命令形状确认（D3）。
      if (flag === '--unregister' || flag.startsWith('--unregister=')) {
        const distro = flag.startsWith('--unregister=') ? flag.slice('--unregister='.length) : args[index + 1]
        if (distro === undefined || distro === '') {
          // 裸调用是用法错误：不产生操作，不臆造确认。
          env.gap('wsl-shell', origin)
          return
        }
        if (typeof distro !== 'string') {
          // 动态发行版名仍标识一次真实删除；命令形状保留为决策范围
          //（与 rsync 的目标处理相同）。
          env.operation(
            'delete',
            {
              kind: 'unknown',
              reason: 'wsl-distro-remove',
              knownScope: ['wsl --unregister (unresolved distribution)'],
            },
            options,
          )
          return
        }
        env.operation(
          'delete',
          {
            kind: 'unknown',
            reason: 'wsl-distro-remove',
            knownScope: [`wsl --unregister ${distro}`],
          },
          options,
        )
        return
      }
      if (manageFlags.has(flag)) {
        env.gap('wsl-shell', origin)
        return
      }
      if (['-d', '--distribution', '-u', '--user', '--cd'].includes(flag)) {
        const value = args[++index]
        if (typeof value !== 'string') {
          env.gap('wsl-context', origin)
          continue
        }
        if (flag === '-d' || flag === '--distribution') context.distribution = value
        else if (flag === '-u' || flag === '--user') context.user = value
        else if (value.startsWith('/')) context.cwd = value
        else env.gap('wsl-context', origin)
        continue
      }
      if (flag.startsWith('-')) {
        env.gap('wsl-shell', origin)
        return
      } // 未建模开关
      // 没有 --exec 时发行版 shell 仍会运行该命令行：分析它。
      emitWslProgram(flag, args.slice(index + 1))
      return
    }
    env.gap('wsl-shell', origin)
    return
  }
  if (name === 'uv' && args[0] === 'run' && typeof args[1] === 'string' && !args[1].startsWith('-')) {
    env.gap('launcher-environment', origin)
    env.child({
      source: { kind: 'argv', executable: args[1], args: args.slice(2) },
      language: 'unknown',
      context: unit.context,
      origin,
    })
    return
  }
  if (['npm', 'pnpm', 'yarn'].includes(name) && args[0] === 'run' && typeof args[1] === 'string') {
    env.child({
      source: { kind: 'package-script', path: 'package.json', script: args[1] },
      context: unit.context,
      origin,
    })
    return
  }
  // 由 heredoc 喂入的 stdin 脚本：附加到 POSIX shell 解释器的 heredoc 就是该
  // 解释器的脚本文本，无论定界符是否加引号。非 shell 接收方
  //（cat、tee、python、sqlite3、…）保持数据位置行为。
  if (
    !unit.powershell &&
    !unit.cmdDialect &&
    HEREDOC_SHELL_RECEIVERS.has(name) &&
    emitHeredocShellChild(name, args, options, env)
  )
    return
  const language = interpreters.get(name) ?? (/^python3\.\d+$/u.test(name) ? 'python' : undefined)
  if (language) return wrapper(language, args, options, env)
  // DSR-031 决定 10：docker run/exec 载荷在远程分发器之前被拦截，使镜像/容器边界
  // 在这里解析；其他 docker 子命令（prune/rm/rmi/volume）留给 commands-remote.js。
  // `docker` 在每种方言中都是外部程序，包括 PowerShell。
  if (name === 'docker' && !unit.cmdDialect && dockerPayloadCommand(args, options, env)) return
  // 同一轮分析的所有命令共享注册表。只有未接管的命令才回退，避免重复运行语义处理器。
  if (env.registry) {
    const outcome = matchNativeCommand({
      registry: env.registry,
      program: name,
      args,
      dialect: unit.powershell ? 'powershell' : unit.cmdDialect === true ? 'cmd' : 'posix',
      domain: unit.context?.domain,
      context: unit.context,
      origin: origin as Record<string, unknown> | undefined,
      condition: unit.condition,
    })
    if (outcome.kind === 'hit') {
      for (const fact of outcome.facts) {
        env.operation(fact.action, fact.target, {
          recursive: fact.recursive,
          preview: fact.preview,
          condition: fact.condition,
          context: { ...unit.context, ...fact.context, ...(fact.domain === undefined ? {} : { domain: fact.domain }) },
          ...(fact.origin !== undefined ? { origin: fact.origin } : {}),
          ...(fact.details !== undefined ? { details: fact.details } : {}),
        })
      }
      for (const finding of outcome.findings) {
        env.candidate(finding.kind, finding.reason, finding.knownScope, origin)
      }
      return
    }
    // 规则未发出操作时沿用目录的覆盖缺口。保留注册表状态，区分预览与尚未建模的命令。
    if (outcome.kind === 'no-risk' || outcome.kind === 'unmodeled') {
      env.gap(unit.cmdDialect === true ? 'cmd-inline' : 'unmodeled-command', origin, outcome.status)
      return
    }
    if (outcome.kind === 'fault') throw outcome.error
  }
  if (resolveRemoteCommand(name, args, options, env)) return
  env.gap(unit.cmdDialect === true ? 'cmd-inline' : 'unmodeled-command', origin)
}
